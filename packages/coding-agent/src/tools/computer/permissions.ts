import { dlopen, FFIType } from "bun:ffi";

export interface ComputerPermissions {
	accessibility: boolean;
	screenRecording: boolean;
}

let read: (() => ComputerPermissions) | null | undefined;

/**
 * Current macOS grants for desktop control. Never prompts and never opens System Settings,
 * unlike the native preflight that runs when an action is attempted.
 * Returns undefined where the grants do not exist or cannot be read.
 */
export function readComputerPermissions(): ComputerPermissions | undefined {
	if (process.platform !== "darwin") return undefined;
	if (read === undefined) {
		try {
			const ax = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", {
				AXIsProcessTrusted: { args: [], returns: FFIType.bool },
			});
			const cg = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
				CGPreflightScreenCaptureAccess: { args: [], returns: FFIType.bool },
			});
			read = () => ({
				accessibility: ax.symbols.AXIsProcessTrusted(),
				screenRecording: cg.symbols.CGPreflightScreenCaptureAccess(),
			});
		} catch {
			read = null;
		}
	}
	return read?.();
}

/** What to tell the model when `computer` is switched on but macOS would refuse it. */
export function missingComputerPermissionNote(
	granted: ComputerPermissions | undefined = readComputerPermissions(),
): string | undefined {
	if (!granted) return undefined;
	const missing = [
		...(granted.accessibility ? [] : ["Accessibility"]),
		...(granted.screenRecording ? [] : ["Screen Recording"]),
	];
	if (missing.length === 0) return undefined;
	return (
		`macOS has not granted ${missing.join(" and ")} to this app, so computer actions that need it will fail. ` +
		"Before calling computer, tell the user to allow it in System Settings → Privacy & Security, " +
		"or use another way that does not need it, such as AppleScript for a scriptable app."
	);
}
