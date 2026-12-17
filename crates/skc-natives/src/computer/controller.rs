//! N-API controller surface for macOS computer-use.
//!
//! Side-effecting methods are thin adapters: they construct an [`InputAction`]
//! and delegate to [`execute_input`]. No direct input controller methods are
//! called from this module.

use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;

use crate::computer::{
	AxActionResult, AxElement, AxSnapshot, ComputerScreenshot, ComputerSupervisorStatus,
	OpenTargetResult,
	ax::{self, AxActionRecord, AxError, AxSnapshotRecord},
	capture::capture_primary_display,
	executor::{
		DisplayContext, ExecError, InputAction, MacPermissionGate, execute_input,
		gate_supervisor_action,
	},
	hotkey,
	input::{MouseButton, guarded_controller},
	open_target::{self, OpenError},
	permissions::{
		PermissionError, require_accessibility_for_input, require_permissions_for_input,
		require_screen_recording_for_capture,
	},
	supervisor::{PointerTolerance, Supervisor},
};

#[napi]
pub struct ComputerController;

#[napi]
impl ComputerController {
	#[napi(constructor)]
	pub const fn new() -> Self {
		Self
	}

	#[napi]
	pub fn screenshot(&self) -> napi::Result<ComputerScreenshot> {
		require_screen_recording_for_capture().map_err(permission_error)?;
		let frame =
			capture_primary_display().map_err(|err| napi::Error::from_reason(format!("{err}")))?;
		Ok(ComputerScreenshot {
			png:           Uint8Array::from(frame.png),
			width_px:      frame.display.width_px,
			height_px:     frame.display.height_px,
			scale_x:       frame.display.scale_x,
			scale_y:       frame.display.scale_y,
			origin_x:      frame.display.origin_x,
			origin_y:      frame.display.origin_y,
			display_epoch: frame.display_epoch as f64,
			capture_id:    frame.capture_id,
		})
	}

	/// Preflight a batch with input before its first action.
	#[napi]
	pub fn check_input_permissions(&self) -> napi::Result<()> {
		require_permissions_for_input().map_err(permission_error)
	}

	#[napi]
	pub fn click(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		button: Option<String>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Click { x, y, button: parse_button(button)? })
	}

	#[napi(js_name = "doubleClick")]
	pub fn double_click(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		button: Option<String>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::DoubleClick {
			x,
			y,
			button: parse_button(button)?,
		})
	}

	#[napi]
	pub fn move_(&self, expected_epoch: Option<f64>, x: f64, y: f64) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Move { x, y })
	}

	#[napi]
	pub fn drag(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		to_x: f64,
		to_y: f64,
		button: Option<String>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Drag {
			x,
			y,
			to_x,
			to_y,
			button: parse_button(button)?,
		})
	}

	#[napi]
	pub fn scroll(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		scroll_x: f64,
		scroll_y: f64,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Scroll { x, y, scroll_x, scroll_y })
	}

	#[napi(js_name = "type")]
	pub fn type_(&self, expected_epoch: Option<f64>, text: String) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Type { text })
	}

	#[napi]
	pub fn keypress(&self, expected_epoch: Option<f64>, keys: Vec<String>) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Keypress { keys })
	}

	#[napi]
	pub fn wait(&self, expected_epoch: Option<f64>, ms: u32) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Wait { ms: u64::from(ms) })
	}

	/// Inspect Accessibility elements of a target app (or frontmost app).
	/// Password/secure fields are excluded and never read.
	#[napi(js_name = "inspectElements")]
	pub fn inspect_elements(
		&self,
		app: Option<String>,
		limit: Option<u32>,
	) -> napi::Result<AxSnapshot> {
		require_accessibility_for_input().map_err(permission_error)?;
		let snap = ax::inspect_elements(app.as_deref(), limit).map_err(ax_error)?;
		Ok(ax_snapshot_to_napi(snap))
	}

	/// Press an inspected Accessibility element `#element_id` in the background
	/// without moving the cursor or stealing focus.
	#[napi(js_name = "axPress")]
	pub fn ax_press(&self, snapshot_id: u32, element_id: u32) -> napi::Result<AxActionResult> {
		Self::gate_background()?;
		let rec = ax::ax_press(snapshot_id, element_id).map_err(ax_error)?;
		Ok(ax_action_to_napi(rec))
	}

	/// Focus an inspected Accessibility element `#element_id` in the background.
	#[napi(js_name = "axFocus")]
	pub fn ax_focus(&self, snapshot_id: u32, element_id: u32) -> napi::Result<AxActionResult> {
		Self::gate_background()?;
		let rec = ax::ax_focus(snapshot_id, element_id).map_err(ax_error)?;
		Ok(ax_action_to_napi(rec))
	}

	/// Write text into an inspected Accessibility element `#element_id` in the
	/// background without moving the cursor or stealing focus.
	#[napi(js_name = "axType")]
	pub fn ax_type(
		&self,
		snapshot_id: u32,
		element_id: u32,
		text: String,
		replace: Option<bool>,
	) -> napi::Result<AxActionResult> {
		Self::gate_background()?;
		let rec =
			ax::ax_type(snapshot_id, element_id, &text, replace.unwrap_or(true)).map_err(ax_error)?;
		Ok(ax_action_to_napi(rec))
	}

	/// Safely resolve and open a macOS app, plain folder, or
	/// `http`/`https`/`mailto` link. When `dryRun` is true, validates without
	/// launching anything.
	#[napi(js_name = "openTarget")]
	pub fn open_target(
		&self,
		target: String,
		background: Option<bool>,
		dry_run: Option<bool>,
	) -> napi::Result<OpenTargetResult> {
		let bg = background.unwrap_or(true);
		let is_dry_run = dry_run.unwrap_or(false);
		if !is_dry_run {
			require_accessibility_for_input().map_err(permission_error)?;
			hotkey::start();
			gate_supervisor_action(Supervisor::global(), &MacPermissionGate, !bg)
				.map_err(exec_error)?;
		}
		let resolved = open_target::execute_open(&target, bg, is_dry_run).map_err(open_error)?;
		Ok(OpenTargetResult {
			kind:       resolved.kind().to_string(),
			resolved:   resolved.display_value(),
			background: bg,
			dry_run:    is_dry_run,
		})
	}

	/// Read-only snapshot of the process-global kill-switch and takeover state.
	#[napi(js_name = "supervisorStatus")]
	pub fn supervisor_status(&self) -> ComputerSupervisorStatus {
		let status = Supervisor::global().status();
		ComputerSupervisorStatus {
			suspended:       status.suspended,
			hotkey_live:     status.hotkey_live,
			heartbeat_fresh: status.heartbeat_fresh,
			user_takeover:   status.user_takeover,
			stop_reason:     status.stop_reason.as_str().to_string(),
		}
	}

	/// Clear transient Drive-mode user takeover before a new user-authorized
	/// turn. Never clears kill-switch suspension (which remains strictly
	/// user-only).
	#[napi(js_name = "clearUserTakeover")]
	pub fn clear_user_takeover(&self) {
		Supervisor::global().clear_user_takeover();
	}

	/// User-only reset of process-global kill-switch suspension and transient
	/// user-takeover state. Never wire this into the model-facing `computer`
	/// tool schema or generic tool dispatch.
	#[napi(js_name = "resetSupervisor")]
	pub fn reset_supervisor(&self) -> ComputerSupervisorStatus {
		Supervisor::global().reset();
		hotkey::reset_arbiter();
		self.supervisor_status()
	}

	/// Configure Drive-mode pointer-movement takeover sensitivity:
	/// `"standard" | "sensitive" | "assistive" | "off"`.
	#[napi(js_name = "setPointerTolerance")]
	pub fn set_pointer_tolerance(&self, tolerance: String) -> napi::Result<()> {
		let parsed = PointerTolerance::parse(&tolerance).ok_or_else(|| {
			napi_error(
				"COMPUTER_COORD_INVALID",
				format!(
					"unknown pointer tolerance '{tolerance}'; expected standard, sensitive, assistive, \
					 or off"
				),
			)
		})?;
		Supervisor::global().set_pointer_tolerance(parsed);
		Ok(())
	}

	fn gate_background() -> napi::Result<()> {
		require_accessibility_for_input().map_err(permission_error)?;
		hotkey::start();
		gate_supervisor_action(Supervisor::global(), &MacPermissionGate, false).map_err(exec_error)
	}

	fn execute(expected_epoch: Option<f64>, action: InputAction) -> napi::Result<()> {
		require_permissions_for_input().map_err(permission_error)?;
		hotkey::start();
		let frame =
			capture_primary_display().map_err(|err| napi::Error::from_reason(format!("{err}")))?;
		let display = frame.display;
		let display_ctx = CapturedDisplayContext { epoch: frame.display_epoch };
		let mut controller = guarded_controller().map_err(permission_error)?;
		let cancel = || {
			let sup = Supervisor::global();
			sup.is_suspended() || sup.is_user_takeover()
		};
		execute_input(
			&action,
			Supervisor::global(),
			&MacPermissionGate,
			&display_ctx,
			expected_epoch.map(epoch_from_f64),
			&display,
			&mut controller,
			&cancel,
		)
		.map_err(exec_error)
	}
}

struct CapturedDisplayContext {
	epoch: u64,
}

impl DisplayContext for CapturedDisplayContext {
	fn current_epoch(&self) -> u64 {
		self.epoch
	}
}

impl Default for ComputerController {
	fn default() -> Self {
		Self::new()
	}
}
fn parse_button(button: Option<String>) -> napi::Result<MouseButton> {
	match button
		.as_deref()
		.unwrap_or("left")
		.to_ascii_lowercase()
		.as_str()
	{
		"left" => Ok(MouseButton::Left),
		"right" => Ok(MouseButton::Right),
		"center" | "middle" => Ok(MouseButton::Center),
		other => Err(napi_error("COMPUTER_COORD_INVALID", format!("unknown mouse button: {other}"))),
	}
}

fn epoch_from_f64(value: f64) -> u64 {
	if value.is_finite() && value >= 0.0 {
		value as u64
	} else {
		u64::MAX
	}
}

fn permission_error(err: PermissionError) -> napi::Error {
	napi_error("COMPUTER_PERMISSION_REQUIRED", err.to_string())
}
fn exec_error(err: ExecError) -> napi::Error {
	napi_error(err.code(), err.to_string())
}
fn ax_error(err: AxError) -> napi::Error {
	napi_error(err.code(), err.to_string())
}
fn open_error(err: OpenError) -> napi::Error {
	napi_error(err.code(), err.to_string())
}

fn ax_snapshot_to_napi(snap: AxSnapshotRecord) -> AxSnapshot {
	AxSnapshot {
		snapshot_id: snap.snapshot_id,
		app_name:    snap.app_name,
		bundle_id:   snap.bundle_id,
		pid:         snap.pid,
		truncated:   snap.truncated,
		elements:    snap
			.elements
			.into_iter()
			.map(|el| AxElement {
				id:            el.id,
				role:          el.role,
				subrole:       el.subrole,
				title:         el.title,
				label:         el.label,
				placeholder:   el.placeholder,
				identifier:    el.identifier,
				value_preview: el.value_preview,
				enabled:       el.enabled,
				actionable:    el.actionable,
				in_dialog:     el.in_dialog,
				dialog_text:   el.dialog_text,
				x:             el.x,
				y:             el.y,
				width:         el.width,
				height:        el.height,
			})
			.collect(),
	}
}

fn ax_action_to_napi(rec: AxActionRecord) -> AxActionResult {
	AxActionResult {
		snapshot_id: rec.snapshot_id,
		element_id:  rec.element_id,
		role:        rec.role,
		label:       rec.label,
		app_name:    rec.app_name,
		pid:         rec.pid,
	}
}

fn napi_error(code: &'static str, reason: String) -> napi::Error {
	napi::Error::new(napi::Status::GenericFailure, format!("{code}: {reason}"))
}
