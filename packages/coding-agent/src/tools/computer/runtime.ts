import { fileURLToPath } from "node:url";
import { isCompiledBinary } from "@sayknow-cli/utils/env";
import type {
	ComputerAxElement,
	ComputerScreenshotDetails,
	NativeAxSnapshot,
	NativeController,
	SingleComputerParams,
} from "../computer";
import type { ToolSession } from "../index";
import { ToolError } from "../tool-errors";
import type { ComputerCondition, ConditionObservation } from "./conditions";

let platformOverrideForTests: NodeJS.Platform | undefined;
let archOverrideForTests: NodeJS.Architecture | undefined;

export function setComputerPlatformForTests(platform: NodeJS.Platform | undefined): void {
	platformOverrideForTests = platform;
}

export function setComputerArchForTests(arch: NodeJS.Architecture | undefined): void {
	archOverrideForTests = arch;
}

function currentComputerPlatform(): NodeJS.Platform {
	return platformOverrideForTests ?? process.platform;
}

function currentComputerArch(): NodeJS.Architecture {
	return archOverrideForTests ?? process.arch;
}

export function isComputerSupportedPlatform(
	platform: NodeJS.Platform = currentComputerPlatform(),
	arch: NodeJS.Architecture = currentComputerArch(),
): boolean {
	return platform === "darwin" && arch === "arm64";
}

/**
 * Whether the computer capability is loaded/advertised at all on this platform.
 * macOS is callable; Linux is listable (support planned); Windows is fully absent.
 */
export function isComputerLoadablePlatform(platform: NodeJS.Platform = process.platform): boolean {
	return platform !== "win32";
}

export function isComputerEnabled(session: Pick<ToolSession, "settings">): boolean {
	const { settings } = session;
	if (settings.get("computer.enabled")) return true;
	if (typeof settings.has === "function") {
		if (settings.has("computer.enabled")) return false;
		if (settings.has("computer.alwaysOn")) return Boolean(settings.get("computer.alwaysOn"));
		return true;
	}
	const enabled = settings.get("computer.enabled");
	if (enabled !== undefined) return Boolean(enabled);
	const alwaysOn = settings.get("computer.alwaysOn");
	if (alwaysOn !== undefined) return Boolean(alwaysOn);
	return false;
}

export function isComputerCallable(
	session: Pick<ToolSession, "settings">,
	platform: NodeJS.Platform = currentComputerPlatform(),
	arch: NodeJS.Architecture = currentComputerArch(),
): boolean {
	return isComputerSupportedPlatform(platform, arch) && isComputerEnabled(session);
}

/**
 * Build the argv to launch the hidden `skc computer __indicator` overlay helper
 * in both compiled-binary and Bun source/package installations. Returns
 * `undefined` inside test runners so automated tests never spawn AppKit panels.
 */
export function resolveIndicatorHelperCommand(
	compiled: boolean = isCompiledBinary(),
	argv1: string | undefined = process.argv[1],
): string[] | undefined {
	if (compiled) return [process.execPath, "computer", "__indicator"];
	if (!argv1 || argv1 === "test" || /\.test\.[^.]+$/.test(argv1)) return undefined;
	const cliEntry = fileURLToPath(new URL("../../cli.ts", import.meta.url));
	return [process.execPath, cliEntry, "computer", "__indicator"];
}

/**
 * Push the current `computer.indicator.enabled` setting and helper launch argv
 * into the native indicator subsystem. Safe no-op when unsupported or mocked.
 */
export function syncComputerIndicatorConfig(
	session: Pick<ToolSession, "settings">,
	controller: Pick<NativeController, "configureIndicator"> | undefined,
): void {
	if (!controller?.configureIndicator) return;
	const raw = session.settings.get("computer.indicator.enabled");
	const enabled = raw === undefined ? true : Boolean(raw);
	controller.configureIndicator(enabled, enabled ? resolveIndicatorHelperCommand() : undefined);
}

const owners = new WeakMap<ToolSession, string>();
const queues = new Map<number, Promise<void>>();
export function ownerFor(session: ToolSession): string {
	let id = owners.get(session);
	if (!id) {
		id = crypto.randomUUID();
		owners.set(session, id);
	}
	return id;
}
export function fail(code: string, message: string): never {
	throw new ToolError(`${code}: ${message}`, { code });
}
export function exclusions(session: Pick<ToolSession, "settings">): string[] {
	const ids = session.settings.get("computer.capture.excludeApps");
	if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim()))
		fail("COMPUTER_APP_EXCLUDED", "Cannot establish exclusion policy.");
	// Bundle ids are case-insensitive; `exe:` paths keep their case for the native exact match.
	const normalize = (id: string): string => {
		const trimmed = id.trim();
		return trimmed.toLowerCase().startsWith("exe:") ? `exe:${trimmed.slice(4)}` : trimmed.toLowerCase();
	};
	return [...new Set(ids.map(normalize))].sort();
}
/** Match normalized policy entries with the same identity rules as native check_app_exclusion. */
export function isAppExcluded(app: string, excluded: readonly string[]): boolean {
	if (!excluded.length) return false;
	const identity = app.trim();
	const id = identity.toLowerCase();
	if (!id || id.startsWith("pid:")) return true;
	if (id.startsWith("exe:")) {
		const path = identity.slice(4).trim();
		return !path || path.includes(".app/") || excluded.includes(`exe:${path}`);
	}
	return excluded.some(entry => id === entry || id.startsWith(`${entry}.`));
}
export function assertCurrent(session: ToolSession, excluded: string[], snap?: NativeAxSnapshot): void {
	if (JSON.stringify(exclusions(session)) !== JSON.stringify(excluded))
		fail("COMPUTER_APP_EXCLUDED", "Exclusion policy changed; inspect again.");
	if (!snap) return;
	if (
		excluded.length &&
		((!snap.bundleId && !snap.appId) || [snap.appId, snap.bundleId].some(id => id && isAppExcluded(id, excluded)))
	)
		fail("COMPUTER_APP_EXCLUDED", "Protected application.");
	if (snap.elements.some(e => e.role === "AXSecureTextField" || e.subrole === "AXSecureTextField"))
		fail("COMPUTER_SECURE_FIELD_BLOCKED", "Secure field.");
}
export async function serialized<T>(pid: number, run: () => Promise<T>): Promise<T> {
	const previous = queues.get(pid);
	const next = Promise.withResolvers<void>();
	queues.set(pid, next.promise);
	try {
		await previous;
		return await run();
	} finally {
		next.resolve();
		if (queues.get(pid) === next.promise) queues.delete(pid);
	}
}
export async function inspect(
	session: ToolSession,
	controller: NativeController,
	app: string | undefined,
	limit: number | undefined,
	excluded: string[],
): Promise<NativeAxSnapshot> {
	assertCurrent(session, excluded);
	if (!controller.inspectElements) fail("COMPUTER_UNAVAILABLE", "Native inspection unavailable.");
	const snapshot = await controller.inspectElements(app, limit, excluded);
	assertCurrent(session, excluded, snapshot);
	return snapshot;
}
export async function observe(
	session: ToolSession,
	controller: NativeController,
	app: string | undefined,
	condition: ComputerCondition,
	excluded: string[],
): Promise<ConditionObservation> {
	if (controller.supervisorStatus?.().suspended) fail("COMPUTER_SUSPENDED", "Supervisor stopped.");
	const observation: ConditionObservation = {};
	const runningApps: string[] = [];
	const apps = new Set<string>();
	let needSnapshot = false;
	function collect(c: ComputerCondition): void {
		if (c.type === "all" || c.type === "any") c.conditions.forEach(collect);
		else if (c.type === "app_running") apps.add(c.app);
		else if (c.type === "screen_changed" || c.type === "screen_stable") {
			if (!controller.streamStatus) fail("COMPUTER_STREAM_UNAVAILABLE", "No active stream.");
			const raw = controller.streamStatus(ownerFor(session), c.stream_id, excluded);
			const adapted =
				"changeSeq" in raw
					? raw
					: raw.active === false
						? fail("COMPUTER_STREAM_UNAVAILABLE", raw.stoppedReason ?? "Live stream is no longer active.")
						: {
								changeSeq: raw.frameSeq,
								msSinceChange: raw.changedAtMs > 0 ? Math.max(0, Date.now() - raw.changedAtMs) : 0,
							};
			observation.screens = {
				...observation.screens,
				[c.stream_id]: adapted,
			};
		} else needSnapshot = true;
	}
	collect(condition);
	for (const name of apps) {
		try {
			await inspect(session, controller, name, 1, excluded);
			runningApps.push(name);
		} catch (error) {
			if (!/COMPUTER_(?:APP_NOT_FOUND|OUT_OF_SCOPE):/.test(String(error))) throw error;
		}
	}
	observation.runningApps = runningApps;
	if (needSnapshot) {
		const snapshot = await inspect(session, controller, app, 200, excluded);
		observation.snapshot = { ...snapshot, elementCount: snapshot.elements.length };
	}
	return observation;
}
function normalized(text?: string): string {
	return (text ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}
export async function resolveLive(
	session: ToolSession,
	controller: NativeController,
	params: SingleComputerParams,
	snapshotId: number | undefined,
	excluded: string[],
) {
	const targets: NativeAxSnapshot[] = [];
	let display: ComputerScreenshotDetails | undefined;
	const resolve = async (ref?: string, x?: number, y?: number) => {
		if (!controller.resolveTarget) fail("COMPUTER_UNAVAILABLE", "Rebuild the native target resolver.");
		assertCurrent(session, excluded);
		const captureId = "capture_id" in params ? params.capture_id : undefined;
		const snap = await controller.resolveTarget(
			snapshotId,
			"element_id" in params ? params.element_id : undefined,
			ref,
			x,
			y,
			excluded,
			captureId,
		);
		assertCurrent(session, excluded, snap);
		if (ref && snap.elements.length > 1) fail("COMPUTER_ELEMENT_AMBIGUOUS", "Ref matches multiple elements.");
		if (ref && !snap.elements.length) fail("COMPUTER_ELEMENT_STALE", "Ref is no longer present.");
		if (snap.elements.length !== 1 || !snap.elements[0]?.token)
			fail("COMPUTER_TARGET_UNVERIFIABLE", "Expected one live target. Inspect again.");
		return snap;
	};
	if (params.action === "ax_focus" || params.action === "ax_press" || params.action === "ax_type")
		targets.push(await resolve(params.ref));
	if ("x" in params || params.action === "click") {
		let expected: ComputerAxElement | undefined;
		if (params.action === "click" && params.ref) {
			expected = (await resolve(params.ref)).elements[0];
			display = controller.activeDisplay?.() ?? controller.primaryDisplay?.();
			if (!display?.scaleX || !display.scaleY || expected.width <= 0 || expected.height <= 0)
				fail("COMPUTER_TARGET_UNVERIFIABLE", "No live display or element bounds.");
			params = {
				...params,
				x: (expected.x + expected.width / 2 - (display.originX ?? 0)) * display.scaleX,
				y: (expected.y + expected.height / 2 - (display.originY ?? 0)) * display.scaleY,
			};
		}
		if (params.x === undefined || params.y === undefined) fail("COMPUTER_COORD_INVALID", "Missing coordinates.");
		const expect = "expect" in params ? params.expect : undefined;
		// K3/K4: an expected ref is resolved live (exclusion, single match, token) before the hit test.
		const expectRef = expect && "ref" in expect ? expect.ref : undefined;
		const expectedRef = expectRef ? await resolve(expectRef) : undefined;
		const hit = await resolve(undefined, params.x, params.y);
		const el = hit.elements[0];
		if (el.surfaceOnly) {
			if (expect || expected) fail("COMPUTER_TARGET_MISMATCH", "Unsupported AX surface.");
			if (session.settings.get("computer.clickVerification") === "required")
				fail("COMPUTER_TARGET_UNVERIFIABLE", "No AX element at this point.");
		}
		if (
			(expected && expected.token !== el.token) ||
			(expectedRef &&
				(expectedRef.pid !== hit.pid || expectRef !== el.ref || expectedRef.elements[0].token !== el.token)) ||
			(expect &&
				!("ref" in expect) &&
				((expect.role && expect.role !== el.role) ||
					(expect.name &&
						![el.title, el.label, el.placeholder].some(n => normalized(n) === normalized(expect.name)))))
		)
			fail(
				"COMPUTER_TARGET_MISMATCH",
				`Found ${el.role} ${normalized(el.title || el.label).slice(0, 80)}. Inspect again.`,
			);
		if (!el.enabled) fail("COMPUTER_ELEMENT_DISABLED", "Target disabled.");
		targets.push(hit);
		if (params.action === "drag") {
			const end = await resolve(undefined, params.to_x, params.to_y);
			const endpoint = end.elements[0];
			if (endpoint.surfaceOnly && session.settings.get("computer.clickVerification") === "required")
				fail("COMPUTER_TARGET_UNVERIFIABLE", "No AX element at the drag destination.");
			if (!endpoint.enabled) fail("COMPUTER_ELEMENT_DISABLED", "Drag destination disabled.");
			targets.push(end);
		}
	}
	return { params, targets, display };
}

export interface DisplayDescriptor {
	index: number;
	uuid: string;
	displayId: number;
	originX: number;
	originY: number;
	widthPt: number;
	heightPt: number;
	widthPx: number;
	heightPx: number;
	scaleX: number;
	scaleY: number;
	main: boolean;
	builtin: boolean;
	mirrored: boolean;
	position: string;
	name?: string | null;
}

const POSITION_ALIASES: Record<string, string> = {
	main: "main",
	메인: "main",
	주: "main",
	builtin: "builtin",
	내장: "builtin",
	left: "left",
	왼쪽: "left",
	right: "right",
	오른쪽: "right",
	above: "above",
	위: "above",
	below: "below",
	아래: "below",
	center: "center",
	가운데: "center",
};

/**
 * Deterministic display selector resolver (⑪ M8).
 * Matches 1-based index, UUID, position keywords (EN/KO), or display name substring.
 */
export function resolveDisplaySelector(
	displays: readonly DisplayDescriptor[],
	selector: number | string,
): DisplayDescriptor {
	if (typeof selector === "number") {
		const hit = displays.find(d => d.index === selector);
		if (!hit) fail("COMPUTER_DISPLAY_NOT_FOUND", `No display with index ${selector}.`);
		return hit;
	}
	const trimmed = selector.trim();
	if (!trimmed) fail("COMPUTER_DISPLAY_NOT_FOUND", "Display selector cannot be empty.");
	if (/^\d+$/.test(trimmed)) {
		const idx = Number.parseInt(trimmed, 10);
		const hit = displays.find(d => d.index === idx);
		if (!hit) fail("COMPUTER_DISPLAY_NOT_FOUND", `No display with index ${idx}.`);
		return hit;
	}
	const exactUuid = displays.find(d => d.uuid.toLowerCase() === trimmed.toLowerCase());
	if (exactUuid) return exactUuid;

	const alias = POSITION_ALIASES[trimmed.toLowerCase()];
	if (alias) {
		const matches =
			alias === "builtin"
				? displays.filter(d => d.builtin)
				: alias === "center"
					? displays.length === 3
						? [displays[1]!]
						: displays.filter(d => d.main)
					: displays.filter(d => d.position === alias);
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) {
			const summary = matches.map(d => `#${d.index} (${d.position})`).join(", ");
			fail("COMPUTER_DISPLAY_AMBIGUOUS", `Selector '${trimmed}' matched multiple displays: ${summary}.`);
		}
		fail("COMPUTER_DISPLAY_NOT_FOUND", `No display matched selector '${trimmed}'.`);
	}

	const lower = trimmed.toLowerCase();
	const byName = displays.filter(d => d.name?.toLowerCase().includes(lower));
	if (byName.length === 1) return byName[0]!;
	if (byName.length > 1) {
		const summary = byName.map(d => `#${d.index} (${d.name ?? d.position})`).join(", ");
		fail("COMPUTER_DISPLAY_AMBIGUOUS", `Selector '${trimmed}' matched multiple displays: ${summary}.`);
	}
	fail("COMPUTER_DISPLAY_NOT_FOUND", `No display matched selector '${trimmed}'.`);
}

export interface BrowserComputerAdapter {
	registerBrowserPid(pid: number): string;
	unregisterBrowserPid(id: string): boolean;
	browserGate(id?: string, strictListener?: boolean): void;
	isSuspended(): boolean;
	activeScopedDisplay(): DisplayDescriptor | undefined;
}

let browserAdapterOverride: BrowserComputerAdapter | null | undefined;

export function setBrowserComputerAdapterForTests(adapter: BrowserComputerAdapter | null | undefined): void {
	browserAdapterOverride = adapter;
}

type BrowserGatedController = NativeController & {
	registerBrowserPid?: (pid: number) => string;
	unregisterBrowserPid?: (id: string) => boolean;
	browserGate?: (id?: string, strictListener?: boolean) => void;
};

export function getBrowserComputerAdapter(
	session: Pick<ToolSession, "settings"> | undefined,
	getController?: () => NativeController | undefined,
): BrowserComputerAdapter | undefined {
	if (browserAdapterOverride !== undefined) return browserAdapterOverride ?? undefined;
	if (!session?.settings) return undefined;
	if (!isComputerCallable(session)) return undefined;
	const ctrl = getController?.() as BrowserGatedController | undefined;
	if (!ctrl?.registerBrowserPid || !ctrl.unregisterBrowserPid || !ctrl.browserGate) return undefined;
	syncComputerIndicatorConfig(session, ctrl);
	return {
		registerBrowserPid: (pid: number) => ctrl.registerBrowserPid!(pid),
		unregisterBrowserPid: (id: string) => ctrl.unregisterBrowserPid!(id),
		browserGate: (id?: string, strictListener?: boolean) => ctrl.browserGate!(id, strictListener),
		isSuspended: () => Boolean(ctrl.supervisorStatus?.().suspended),
		activeScopedDisplay: () => {
			const status = ctrl.displayScopeStatus?.();
			if (status?.status !== "active" || !status.uuid) return undefined;
			return ctrl.listDisplays?.().find(d => d.uuid === status.uuid);
		},
	};
}
