//! macOS TCC permission preflight for computer-use (macOS).
//!
//! # Overview
//! Two distinct TCC permissions gate the computer tool:
//! - **Screen Recording** — required for `screenshot` capture (see
//!   [`super::capture`]).
//! - **Accessibility** — required for input injection (click/type/etc.). This
//!   is a *separate* grant from Screen Recording.
//!
//! This module performs non-prompting preflight checks and can open the correct
//! System Settings pane so the user can grant a missing permission, then retry.
//! It never injects input and never blocks; callers gate side effects on
//! [`preflight`] and surface [`PermissionError`] when a required grant is
//! missing rather than acting on a stale assumption.

use std::process::Command;

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
	/// Returns whether the current process is a trusted Accessibility client
	/// (no prompt). Equivalent to `AXIsProcessTrustedWithOptions(NULL)`.
	fn AXIsProcessTrusted() -> bool;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	/// Returns whether the current process already has Screen Recording access,
	/// without prompting.
	fn CGPreflightScreenCaptureAccess() -> bool;
}

/// A TCC permission the computer tool depends on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TccPermission {
	/// Accessibility — required for input injection.
	Accessibility,
	/// Screen Recording — required for screen capture.
	ScreenRecording,
}

impl TccPermission {
	/// The `x-apple.systempreferences:` URL for this permission's settings pane.
	#[must_use]
	pub const fn settings_url(self) -> &'static str {
		match self {
			Self::Accessibility => {
				"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
			},
			Self::ScreenRecording => {
				"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
			},
		}
	}
}

/// Current grant state for the permissions the computer tool needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreflightStatus {
	/// Whether Accessibility (input injection) is granted.
	pub accessibility:    bool,
	/// Whether Screen Recording (capture) is granted.
	pub screen_recording: bool,
}

/// Missing grants for the requested computer operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionError {
	/// The input permission is missing.
	Accessibility,
	/// The screen capture permission is missing.
	ScreenRecording,
	/// Both grants are missing for an input operation.
	Both,
}

impl PermissionError {
	const fn settings_pane(self) -> TccPermission {
		match self {
			Self::Accessibility => TccPermission::Accessibility,
			Self::ScreenRecording | Self::Both => TccPermission::ScreenRecording,
		}
	}

	fn guide_user(self) -> Self {
		let _ = open_settings(self.settings_pane());
		self
	}
}

impl std::fmt::Display for PermissionError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		let missing = match self {
			Self::Accessibility => {
				"Accessibility permission is required to control the mouse or keyboard."
			},
			Self::ScreenRecording => "Screen Recording permission is required to capture the screen.",
			Self::Both => {
				"Screen Recording and Accessibility permissions are required to control the desktop."
			},
		};
		write!(
			f,
			"{missing} Grant the missing permissions in System Settings → Privacy & Security, then \
			 retry."
		)
	}
}

impl std::error::Error for PermissionError {}

/// Whether the process is a trusted Accessibility client (no prompt).
#[must_use]
pub fn accessibility_granted() -> bool {
	// SAFETY: `AXIsProcessTrusted` takes no arguments and only reads the current
	// process's TCC trust state.
	unsafe { AXIsProcessTrusted() }
}

/// Whether the process already has Screen Recording access (no prompt).
#[must_use]
pub fn screen_recording_granted() -> bool {
	// SAFETY: `CGPreflightScreenCaptureAccess` takes no arguments and only reads
	// the current process's capture-access state.
	unsafe { CGPreflightScreenCaptureAccess() }
}

/// Read the current grant state for both required permissions.
#[must_use]
pub fn preflight() -> PreflightStatus {
	PreflightStatus {
		accessibility:    accessibility_granted(),
		screen_recording: screen_recording_granted(),
	}
}

/// Open the System Settings pane for `permission` via `open(1)`. Best-effort;
/// returns whether the launch was spawned successfully.
pub fn open_settings(permission: TccPermission) -> bool {
	Command::new("open")
		.arg(permission.settings_url())
		.status()
		.is_ok_and(|status| status.success())
}

/// Ensure Accessibility is granted for input injection.
///
/// On failure, opens the Accessibility settings pane and returns
/// [`PermissionError`] so the caller can fail closed and prompt a
/// grant-then-retry — never proceeding to inject input.
///
/// # Errors
/// Returns [`PermissionError`] when Accessibility is not granted.
pub fn require_accessibility_for_input() -> Result<(), PermissionError> {
	if accessibility_granted() {
		return Ok(());
	}
	Err(PermissionError::Accessibility.guide_user())
}

/// Ensure Screen Recording is granted for capture.
///
/// On failure, opens the Screen Recording settings pane and returns
/// [`PermissionError`].
///
/// # Errors
/// Returns [`PermissionError`] when Screen Recording is not granted.
pub fn require_screen_recording_for_capture() -> Result<(), PermissionError> {
	if screen_recording_granted() {
		return Ok(());
	}
	Err(PermissionError::ScreenRecording.guide_user())
}

/// Check both grants before capturing an input frame or posting input.
///
/// # Errors
/// Reports each missing grant and opens the first relevant Settings pane.
pub fn require_permissions_for_input() -> Result<(), PermissionError> {
	input_permissions(preflight()).map_err(PermissionError::guide_user)
}

const fn input_permissions(status: PreflightStatus) -> Result<(), PermissionError> {
	match (status.screen_recording, status.accessibility) {
		(true, true) => Ok(()),
		(true, false) => Err(PermissionError::Accessibility),
		(false, true) => Err(PermissionError::ScreenRecording),
		(false, false) => Err(PermissionError::Both),
	}
}

#[cfg(test)]
mod tests {
	use super::{PermissionError, PreflightStatus, TccPermission, input_permissions, preflight};

	#[test]
	fn settings_urls_target_the_privacy_panes() {
		assert!(
			TccPermission::Accessibility
				.settings_url()
				.contains("Privacy_Accessibility")
		);
		assert!(
			TccPermission::ScreenRecording
				.settings_url()
				.contains("Privacy_ScreenCapture")
		);
	}

	#[test]
	fn input_preflight_reports_every_missing_grant() {
		let cases = [
			(true, true, Ok(())),
			(true, false, Err(PermissionError::Accessibility)),
			(false, true, Err(PermissionError::ScreenRecording)),
			(false, false, Err(PermissionError::Both)),
		];
		for (screen_recording, accessibility, expected) in cases {
			assert_eq!(
				input_permissions(PreflightStatus { screen_recording, accessibility }),
				expected
			);
		}
		assert_eq!(PermissionError::Both.settings_pane(), TccPermission::ScreenRecording);
		assert!(
			PermissionError::Both
				.to_string()
				.contains("Screen Recording and Accessibility")
		);
	}

	/// Reports the live TCC grant state. Ignored by default (result depends on
	/// the host's granted permissions); run explicitly to learn whether input
	/// injection (Accessibility) is currently possible.
	#[test]
	#[ignore = "reports live TCC grant state; environment-dependent"]
	fn report_live_preflight() {
		let status = preflight();
		println!(
			"TCC preflight: accessibility={} screen_recording={}",
			status.accessibility, status.screen_recording
		);
	}
}
