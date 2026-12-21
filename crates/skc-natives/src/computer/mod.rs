//! Native computer-use primitives (macOS-only v1).
//!
//! # Overview
//! This module backs the model-facing `computer` tool: OS-native control of the
//! real macOS desktop via the `OpenAI` computer-use action set (`screenshot`,
//! `click`, `double_click`, `move`, `drag`, `scroll`, `type`, `keypress`,
//! `wait`).
//!
//! # Status
//! Slice 1 foundation. Only the framework-free coordinate contract
//! ([`coords`]) ships so far; it is unit-testable without a display or granted
//! TCC permissions. The native capture/input backend, the kill-switch
//! supervisor + event-tap lifecycle, and the napi `ComputerController` surface
//! land in later slices. See `docs/computer-use/` for the approved spec, the
//! consensus plan, and the architecture decision record.
//!
//! # Architecture
//! ```text
//! model -> packages/coding-agent (computer tool, exact OpenAI schema)
//!       -> packages/natives (napi bindings)
//!       -> skc-natives::computer (execute_action state machine + backend)
//! ```

pub mod arbiter;
pub mod ax;
#[cfg(test)]
mod bypass_guard;
#[cfg(target_os = "macos")]
pub mod capture;
#[cfg(target_os = "macos")]
pub mod capture_stream;
#[cfg(target_os = "macos")]
pub mod controller;
pub mod coords;
#[cfg(target_os = "macos")]
pub mod display;
pub mod executor;
#[cfg(target_os = "macos")]
pub mod hotkey;
#[cfg(target_os = "macos")]
pub mod indicator;
pub mod input;
#[cfg(target_os = "macos")]
pub mod lease;
pub mod open_target;
#[cfg(target_os = "macos")]
pub mod permissions;
#[cfg(target_os = "macos")]
pub mod scope;
#[cfg(target_os = "macos")]
pub mod screen;
pub mod supervisor;
#[cfg(target_os = "macos")]
pub mod virtual_display;

pub use arbiter::{ArbiterDecision, InputArbiter, ObservedInput, ObservedInputKind};
pub use ax::{AxActionRecord, AxElementRecord, AxError, AxSnapshotRecord};
#[cfg(target_os = "macos")]
pub use capture::{CaptureError, CapturedFrame, capture_primary_display, current_display_epoch};
#[cfg(target_os = "macos")]
pub use controller::ComputerController;
pub use coords::{CoordError, LogicalPoint, NormalizedDisplay};
pub use input::{EventSink, InputController, InputError, MouseButton};
use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
pub use open_target::{OpenError, OpenTarget};
#[cfg(target_os = "macos")]
pub use permissions::{PermissionError, PreflightStatus, TccPermission, preflight};
pub use supervisor::{PointerTolerance, StopReason, Supervisor, SupervisorStatus};

/// A captured primary-display screenshot returned to JS.
///
/// `width_px`/`height_px` are the physical pixels that define the action
/// coordinate space (see the coordinate contract); the scale/origin map them to
/// macOS logical points.
#[napi(object)]
pub struct ComputerScreenshot {
	/// PNG-encoded image bytes.
	pub png:           Uint8Array,
	/// Screenshot width in physical pixels.
	pub width_px:      u32,
	/// Screenshot height in physical pixels.
	pub height_px:     u32,
	/// Physical-pixels-per-logical-point along X.
	pub scale_x:       f64,
	/// Physical-pixels-per-logical-point along Y.
	pub scale_y:       f64,
	/// Logical origin X of the display (points).
	pub origin_x:      f64,
	/// Logical origin Y of the display (points).
	pub origin_y:      f64,
	/// Stable hash of the display geometry used for stale-display checks.
	pub display_epoch: f64,
	/// Process-local opaque capture id.
	pub capture_id:    u32,
}

/// Primary-display geometry without pixels (`primaryDisplay`). Same contract
/// as [`ComputerScreenshot`]'s geometry fields.
#[napi(object)]
pub struct ComputerDisplay {
	pub width_px:      u32,
	pub height_px:     u32,
	pub scale_x:       f64,
	pub scale_y:       f64,
	pub origin_x:      f64,
	pub origin_y:      f64,
	pub display_epoch: f64,
}

/// Commit guard required by every mutating native call.
///
/// `leases` absent (allow mode): the commit resolves its live targets, reuses
/// any covering lease `owner` already holds (explicit or lane included), takes
/// automatic leases for the rest, validates them, re-checks the gate token,
/// and only then writes. Newly taken leases are released on any failure and
/// otherwise live until `shutdown(owner)`.
///
/// `leases` present (confirm/lane mode): only these ids are validated and
/// nothing is acquired; an empty list, empty id, or id `owner` does not hold
/// fails with `COMPUTER_LEASE_UNAVAILABLE`.
///
/// Required coverage: the target app/window for `commitAx`; for HID input the
/// global `drive` lease plus the app/window under every pointer point (drag:
/// start and end) or the frontmost app for keyboard input. `tokens` are the
/// gate tokens from `resolveTarget`, one per resolved point (drag: start, end)
/// or one for `commitAx`. `excluded` is the effective excluded-app list.
#[napi(object)]
pub struct ComputerGuard {
	pub owner:      String,
	pub leases:     Option<Vec<String>>,
	pub tokens:     Vec<String>,
	pub excluded:   Vec<String>,
	/// Frame the coordinates came from. Not validated natively yet; the frame
	/// registry lands with the capture (SCK) stage.
	pub capture_id: Option<u32>,
}

/// One app (`pid`) or window (`pid` + `CGWindowID`) to reserve.
#[napi(object)]
pub struct ComputerLeaseTarget {
	pub pid:       i32,
	pub window_id: Option<u32>,
}

/// Result of `reserve`: every covering lease (reused ones included) and the
/// subset this call newly acquired.
#[napi(object)]
pub struct ComputerReservation {
	pub leases:   Vec<String>,
	pub acquired: Vec<String>,
}

/// One inspected macOS Accessibility element (password/secure fields excluded).
#[napi(object)]
pub struct AxElement {
	pub id:            u32,
	/// Stable `r1_…` ref; absent when the app has no bundle id or exe path.
	#[napi(js_name = "ref")]
	pub reference:     Option<String>,
	/// Canonical selector JSON backing `ref`.
	pub selector:      Option<String>,
	/// Gate token (`t1_…`) compared at commit.
	pub token:         String,
	/// `CGWindowID` of the element's window, when identified.
	pub window_id:     Option<u32>,
	/// Hit-test reached only the window/app surface (AX-unsupported content).
	pub surface_only:  bool,
	pub role:          String,
	pub subrole:       Option<String>,
	pub title:         Option<String>,
	pub label:         Option<String>,
	pub placeholder:   Option<String>,
	pub identifier:    Option<String>,
	pub value_preview: Option<String>,
	pub enabled:       bool,
	pub actionable:    bool,
	pub in_dialog:     bool,
	pub dialog_text:   Option<String>,
	pub x:             f64,
	pub y:             f64,
	pub width:         f64,
	pub height:        f64,
}

/// Snapshot of inspected Accessibility elements for one target application.
#[napi(object)]
pub struct AxSnapshot {
	pub snapshot_id:   u32,
	pub app_name:      String,
	/// Lease/exclusion app id: bundle id, else `exe:<path>`, else `pid:<n>`.
	pub app_id:        String,
	pub bundle_id:     Option<String>,
	pub pid:           i32,
	pub truncated:     bool,
	pub elements:      Vec<AxElement>,
	/// Sanitized titles of the app's windows (for title-based waits).
	pub window_titles: Option<Vec<String>>,
}

/// Result of a background Accessibility commit (`commitAx`).
#[napi(object)]
pub struct AxActionResult {
	pub snapshot_id: u32,
	pub element_id:  u32,
	pub role:        String,
	pub label:       String,
	pub app_name:    String,
	pub pid:         i32,
}

/// Result of resolving/opening an application, plain folder, or allowed URL.
#[napi(object)]
pub struct OpenTargetResult {
	pub kind:       String,
	pub resolved:   String,
	pub background: bool,
	pub dry_run:    bool,
}

/// Read-only snapshot of the native kill-switch and takeover supervisor.
#[napi(object)]
pub struct ComputerSupervisorStatus {
	pub suspended:       bool,
	pub hotkey_live:     bool,
	pub heartbeat_fresh: bool,
	pub user_takeover:   bool,
	pub stop_reason:     String,
}

/// Options for filtered screenshot capture (`capture`).
#[napi(object)]
pub struct ComputerCaptureOptions {
	/// Target kind: `"display"` (default), `"window"`, or `"region"`.
	pub target:         Option<String>,
	/// Target app name/bundle id for `"window"` capture.
	pub app:            Option<String>,
	/// Optional window title substring for `"window"` capture.
	pub title_contains: Option<String>,
	/// Logical crop rect for `"region"` capture.
	pub x:              Option<f64>,
	pub y:              Option<f64>,
	pub width:          Option<f64>,
	pub height:         Option<f64>,
	/// Effective excluded app bundle ids / `exe:` paths.
	pub excluded:       Option<Vec<String>>,
	/// Timeout in milliseconds (defaults to 5000).
	pub timeout_ms:     Option<u32>,
}

/// Options for starting a live capture stream (`liveStart`).
#[napi(object)]
pub struct ComputerLiveStartOptions {
	pub owner:             String,
	pub target:            Option<String>,
	pub x:                 Option<f64>,
	pub y:                 Option<f64>,
	pub width:             Option<f64>,
	pub height:            Option<f64>,
	pub fps:               Option<u32>,
	pub max_duration_secs: Option<u32>,
	pub excluded:          Option<Vec<String>>,
}

/// Frame or unchanged marker returned by `liveFrame`.
#[napi(object)]
pub struct ComputerLiveFrame {
	pub stream_id:      String,
	pub frame_seq:      f64,
	pub unchanged:      bool,
	pub active:         bool,
	pub stopped_reason: Option<String>,
	pub png:            Option<Uint8Array>,
	pub width_px:       Option<u32>,
	pub height_px:      Option<u32>,
	pub scale_x:        Option<f64>,
	pub scale_y:        Option<f64>,
	pub origin_x:       Option<f64>,
	pub origin_y:       Option<f64>,
	pub display_epoch:  Option<f64>,
	pub capture_id:     Option<u32>,
}

/// Read-only live stream status returned by `streamStatus`.
#[napi(object)]
pub struct ComputerStreamStatus {
	pub stream_id:      String,
	pub frame_seq:      f64,
	pub changed_at_ms:  f64,
	pub active:         bool,
	pub stopped_reason: Option<String>,
}

/// One physical display returned by `listDisplays`.
#[napi(object)]
pub struct ComputerDisplayInfo {
	pub index:      u32,
	pub uuid:       String,
	pub display_id: u32,
	pub origin_x:   f64,
	pub origin_y:   f64,
	pub width_pt:   f64,
	pub height_pt:  f64,
	pub width_px:   u32,
	pub height_px:  u32,
	pub scale_x:    f64,
	pub scale_y:    f64,
	pub main:       bool,
	pub builtin:    bool,
	pub mirrored:   bool,
	pub position:   String,
	pub name:       Option<String>,
}

/// Process-global display scope status returned by `displayScopeStatus` /
/// `setDisplayScope`.
#[napi(object)]
pub struct ComputerDisplayScopeStatus {
	pub status:     String,
	pub uuid:       Option<String>,
	pub display_id: Option<u32>,
	pub index:      Option<u32>,
	pub generation: f64,
}

/// Overlay indicator subsystem status returned by `indicatorStatus`.
#[napi(object)]
pub struct ComputerIndicatorStatus {
	pub state:             String,
	pub active_count:      u32,
	pub browser_pid_count: u32,
	pub helper_pid:        Option<i32>,
}

/// Virtual display isolation status returned by `isolateStart` /
/// `isolateStatus`.
#[napi(object)]
pub struct ComputerVirtualDisplayStatus {
	pub active:           bool,
	pub display_id:       Option<u32>,
	pub isolated_windows: u32,
	pub journal_id:       Option<String>,
	pub cleanup_failed:   bool,
}

/// Result of `isolateStop` / `recoverIsolatedWindows`.
#[napi(object)]
pub struct ComputerRestoreReport {
	pub restored: u32,
	pub missing:  u32,
	pub failed:   u32,
}

/// Run the blocking `AppKit` indicator overlay helper loop (macOS only).
/// Invoked exclusively by the hidden `skc computer __indicator` subprocess.
#[napi(js_name = "runComputerIndicatorHelper")]
#[cfg_attr(not(target_os = "macos"), allow(clippy::missing_const_for_fn))]
pub fn run_computer_indicator_helper() -> i32 {
	#[cfg(target_os = "macos")]
	{
		indicator::run_overlay_helper()
	}
	#[cfg(not(target_os = "macos"))]
	{
		0
	}
}

/// Capture the primary display for JS callers (macOS).
///
/// Requires the Screen Recording permission. This is the read-only `screenshot`
/// primitive of the computer-use tool; input primitives land behind the same
/// surface once the Accessibility gate is satisfied in a granted `skc` process.
///
/// # Errors
/// Returns an error if Screen Recording is not granted or capture fails.
#[napi(js_name = "computerScreenshot")]
pub fn computer_screenshot() -> napi::Result<ComputerScreenshot> {
	#[cfg(target_os = "macos")]
	{
		ComputerController::new().screenshot()
	}
	#[cfg(not(target_os = "macos"))]
	{
		Err(napi::Error::from_reason("computer screenshot capture is only supported on macOS"))
	}
}
