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
pub mod controller;
pub mod coords;
pub mod executor;
#[cfg(target_os = "macos")]
pub mod hotkey;
pub mod input;
pub mod open_target;
#[cfg(target_os = "macos")]
pub mod permissions;
pub mod supervisor;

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

/// One inspected macOS Accessibility element (password/secure fields excluded).
#[napi(object)]
pub struct AxElement {
	pub id:            u32,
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
	pub snapshot_id: u32,
	pub app_name:    String,
	pub bundle_id:   Option<String>,
	pub pid:         i32,
	pub truncated:   bool,
	pub elements:    Vec<AxElement>,
}

/// Result of a background Accessibility action (`axPress`, `axType`,
/// `axFocus`).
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
