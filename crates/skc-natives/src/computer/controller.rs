//! N-API controller surface for macOS computer-use.
//!
//! Side-effecting methods are thin adapters: they construct an [`InputAction`]
//! and delegate to [`execute_input`]. No direct input controller methods are
//! called from this module.
//!
//! Every mutating call carries a [`ComputerGuard`] (owner, optional leases,
//! gate tokens, exclusion list). The commit re-resolves the live target
//! natively, then validates the guard's leases (confirm/lane) or reserves its
//! own (allow), and refuses with zero input when the lease, token, or
//! exclusion check fails. Input reads
//! only display geometry ([`current_display_descriptor`]); pixel capture stays
//! on the separate `screenshot` path.

use std::{
	collections::HashMap,
	sync::{
		Arc, LazyLock,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use parking_lot::Mutex;

use crate::computer::{
	AxActionResult, AxElement, AxSnapshot, ComputerCaptureOptions, ComputerDisplay,
	ComputerDisplayInfo, ComputerDisplayScopeStatus, ComputerGuard, ComputerIndicatorStatus,
	ComputerLeaseTarget, ComputerLiveFrame, ComputerLiveStartOptions, ComputerReservation,
	ComputerRestoreReport, ComputerScreenshot, ComputerStreamStatus, ComputerSupervisorStatus,
	ComputerVirtualDisplayStatus, OpenTargetResult,
	ax::{self, AxActionRecord, AxElementRecord, AxError, AxSnapshotRecord},
	capture::{capture_primary_display, current_display_descriptor, display_epoch},
	capture_stream,
	coords::{CoordError, FrameKind, FrameRegistry, NormalizedDisplay, RegisteredFrame},
	display,
	executor::{
		DisplayContext, ExecError, InputAction, MacPermissionGate, execute_input,
		gate_supervisor_action,
	},
	hotkey, indicator,
	input::{MouseButton, guarded_controller},
	lease,
	open_target::{self, OpenError, OpenTarget},
	permissions::{
		PermissionError, accessibility_granted, require_accessibility_for_input,
		require_permissions_for_input, require_screen_recording_for_capture,
	},
	scope::{self, DisplayGeometry, OpenKind, ScopeSnapshot},
	screen::{self, AppFilter, CaptureBackend, LogicalCrop},
	supervisor::{PointerTolerance, Supervisor},
	virtual_display,
};

static FRAME_REGISTRY: LazyLock<Mutex<FrameRegistry>> =
	LazyLock::new(|| Mutex::new(FrameRegistry::new()));

#[napi]
pub struct ComputerController;

#[napi]
impl ComputerController {
	#[napi(constructor)]
	pub const fn new() -> Self {
		Self
	}

	/// Filtered capture supporting `display`, `window`, and `region` targets
	/// with K5 OS branching, K6 app exclusions, M7 indicator exclusion, and ⑪
	/// display scope enforcement.
	#[napi]
	pub fn capture(&self, opts: Option<ComputerCaptureOptions>) -> napi::Result<ComputerScreenshot> {
		require_screen_recording_for_capture().map_err(permission_error)?;
		let opts = opts.unwrap_or(ComputerCaptureOptions {
			target:         None,
			app:            None,
			title_contains: None,
			x:              None,
			y:              None,
			width:          None,
			height:         None,
			excluded:       None,
			timeout_ms:     None,
		});
		let target = opts.target.as_deref().unwrap_or("display");
		let excluded = opts.excluded.unwrap_or_default();
		let is_display = target == "display";
		let backend = screen::select_capture_backend(
			screen::macos_major_version(),
			is_display,
			!excluded.is_empty(),
		)
		.map_err(|code| {
			napi_error(code, "filtered/targeted capture requires macOS 14+".to_string())
		})?;

		let active_disp = scope::active_display_info().map_err(scope_error)?;

		if backend == CaptureBackend::LegacyCoreGraphics {
			let frame =
				capture_primary_display().map_err(|err| napi::Error::from_reason(format!("{err}")))?;
			FRAME_REGISTRY.lock().insert(RegisteredFrame {
				capture_id:    frame.capture_id,
				display:       frame.display,
				display_epoch: frame.display_epoch,
				display_id:    active_disp.display_id,
				kind:          FrameKind::Display,
			});
			return Ok(ComputerScreenshot {
				png:           Uint8Array::from(frame.png),
				width_px:      frame.display.width_px,
				height_px:     frame.display.height_px,
				scale_x:       frame.display.scale_x,
				scale_y:       frame.display.scale_y,
				origin_x:      frame.display.origin_x,
				origin_y:      frame.display.origin_y,
				display_epoch: frame.display_epoch as f64,
				capture_id:    frame.capture_id,
			});
		}

		// Collect excluded PIDs (policy exclusions + M7 indicator helper PIDs).
		let mut excluded_pids = ax::running_pids_matching_exclusions(&excluded);
		excluded_pids.extend(indicator::live_indicator_pids());
		excluded_pids.sort_unstable();
		excluded_pids.dedup();

		let (crop, frame_kind) = match target {
			"display" => (None, FrameKind::Display),
			"region" => {
				let (Some(x), Some(y), Some(w), Some(h)) = (opts.x, opts.y, opts.width, opts.height)
				else {
					return Err(napi_error(
						"COMPUTER_COORD_INVALID",
						"region capture requires x, y, width, height".to_string(),
					));
				};
				(Some(LogicalCrop { x, y, width: w, height: h }), FrameKind::Region)
			},
			"window" => {
				let app = opts.app.as_deref().ok_or_else(|| {
					napi_error(
						"COMPUTER_CAPTURE_TARGET_NOT_FOUND",
						"window capture requires app".to_string(),
					)
				})?;
				let (pid, _) = ax::app_identity(Some(app), &excluded).map_err(ax_error)?;
				let mut candidates =
					ax::visible_window_candidates_for_pid(pid, opts.title_contains.is_some());
				let (scope_snap, _, displays) = scope::refresh_and_get();
				if let ScopeSnapshot::Active { uuid, .. } = &scope_snap {
					let had_any = !candidates.is_empty();
					let geoms: Vec<DisplayGeometry> =
						displays.iter().map(DisplayGeometry::from).collect();
					candidates.retain(|w| {
						scope::window_in_scope(
							scope::Rect::new(w.x, w.y, w.width, w.height),
							&geoms,
							uuid,
						)
					});
					if had_any && candidates.is_empty() {
						return Err(scope_error(scope::ScopeError::OutOfScope));
					}
				}
				let w = ax::select_window_candidate(&candidates, opts.title_contains.as_deref())
					.map_err(|(code, msg)| napi_error(code, msg.to_string()))?;
				(
					Some(LogicalCrop { x: w.x, y: w.y, width: w.width, height: w.height }),
					FrameKind::Window {
						window_id: w.window_id,
						origin_x:  w.x,
						origin_y:  w.y,
						width:     w.width,
						height:    w.height,
					},
				)
			},
			other => {
				return Err(napi_error(
					"COMPUTER_COORD_INVALID",
					format!("unknown capture target '{other}'"),
				));
			},
		};

		let timeout_ms = u64::from(opts.timeout_ms.unwrap_or(5_000).clamp(250, 30_000));
		let deadline = Instant::now() + Duration::from_millis(timeout_ms);
		let captured = screen::capture_display_filtered(
			active_disp.display_id,
			AppFilter::ExceptApps(&excluded_pids),
			crop,
			deadline,
		)
		.map_err(|err| napi_error("COMPUTER_CAPTURE_FAILED", err.to_string()))?;

		FRAME_REGISTRY.lock().insert(RegisteredFrame {
			capture_id:    captured.capture_id,
			display:       captured.display,
			display_epoch: captured.display_epoch,
			display_id:    captured.display_id,
			kind:          frame_kind,
		});

		Ok(ComputerScreenshot {
			png:           Uint8Array::from(captured.png),
			width_px:      captured.display.width_px,
			height_px:     captured.display.height_px,
			scale_x:       captured.display.scale_x,
			scale_y:       captured.display.scale_y,
			origin_x:      captured.display.origin_x,
			origin_y:      captured.display.origin_y,
			display_epoch: captured.display_epoch as f64,
			capture_id:    captured.capture_id,
		})
	}

	/// Active display geometry without capturing pixels (scoped display when
	/// display scope is active, otherwise primary display).
	#[napi(js_name = "activeDisplay")]
	pub fn active_display(&self) -> napi::Result<ComputerDisplay> {
		let info = scope::active_display_info().map_err(scope_error)?;
		let norm = info.to_normalized();
		Ok(ComputerDisplay {
			width_px:      norm.width_px,
			height_px:     norm.height_px,
			scale_x:       norm.scale_x,
			scale_y:       norm.scale_y,
			origin_x:      norm.origin_x,
			origin_y:      norm.origin_y,
			display_epoch: display_epoch(&norm) as f64,
		})
	}

	#[napi]
	pub fn screenshot(&self) -> napi::Result<ComputerScreenshot> {
		self.capture(None)
	}

	/// Primary-display geometry without capturing pixels (no Screen Recording
	/// needed). Used to map AX logical frames (e.g. ref centers) into the
	/// screenshot physical-pixel space.
	#[napi(js_name = "primaryDisplay")]
	pub fn primary_display(&self) -> ComputerDisplay {
		let display = current_display_descriptor();
		ComputerDisplay {
			width_px:      display.width_px,
			height_px:     display.height_px,
			scale_x:       display.scale_x,
			scale_y:       display.scale_y,
			origin_x:      display.origin_x,
			origin_y:      display.origin_y,
			display_epoch: display_epoch(&display) as f64,
		}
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
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(
			expected_epoch,
			InputAction::Click { x, y, button: parse_button(button)? },
			guard,
		)
	}

	#[napi(js_name = "doubleClick")]
	pub fn double_click(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		button: Option<String>,
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(
			expected_epoch,
			InputAction::DoubleClick { x, y, button: parse_button(button)? },
			guard,
		)
	}

	#[napi]
	pub fn move_(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Move { x, y }, guard)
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
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(
			expected_epoch,
			InputAction::Drag { x, y, to_x, to_y, button: parse_button(button)? },
			guard,
		)
	}

	#[napi]
	pub fn scroll(
		&self,
		expected_epoch: Option<f64>,
		x: f64,
		y: f64,
		scroll_x: f64,
		scroll_y: f64,
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Scroll { x, y, scroll_x, scroll_y }, guard)
	}

	#[napi(js_name = "type")]
	pub fn type_(
		&self,
		expected_epoch: Option<f64>,
		text: String,
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Type { text }, guard)
	}

	#[napi]
	pub fn keypress(
		&self,
		expected_epoch: Option<f64>,
		keys: Vec<String>,
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		Self::execute(expected_epoch, InputAction::Keypress { keys }, guard)
	}

	/// Abort-aware wait that runs off the JS thread. Same preflight as other
	/// input (permissions, hotkey, supervisor gate, display epoch); stops early
	/// with `COMPUTER_CANCELLED` on kill-switch, user takeover, `cancelWait`, or
	/// `shutdown(owner)`. `ms` is capped at 60s. `cancelId` must be
	/// `"<owner>:<unique>"` and not already in flight.
	#[napi]
	pub async fn wait(
		&self,
		expected_epoch: Option<f64>,
		ms: u32,
		cancel_id: Option<String>,
	) -> napi::Result<()> {
		let ticket = match cancel_id {
			Some(id) => Some(
				WAITS
					.register(id)
					.map_err(|reason| napi_error("COMPUTER_WAIT_INVALID", reason))?,
			),
			None => None,
		};
		on_worker_thread("computer-wait", move || {
			let action = InputAction::Wait { ms: u64::from(ms).min(MAX_WAIT_MS) };
			require_permissions_for_input().map_err(permission_error)?;
			hotkey::start();
			let aborted = || ticket.as_ref().is_some_and(|t| t.is_cancelled());
			let disp = current_display_descriptor();
			Self::dispatch(expected_epoch, &action, &disp, display_epoch(&disp), &aborted)
		})
		.await
	}

	/// Abort an in-flight `wait` by its `cancelId`. A cancel that arrives
	/// before the wait registers is remembered briefly (bounded) so it still
	/// applies.
	#[napi(js_name = "cancelWait")]
	pub fn cancel_wait(&self, cancel_id: String) {
		WAITS.cancel(&cancel_id);
	}

	/// Inspect Accessibility elements of a target app (or frontmost app).
	/// Password/secure fields are excluded and never read; an excluded target
	/// app is refused before any AX read. Runs on a dedicated thread so
	/// concurrent lanes do not serialize on the JS thread or a shared pool.
	#[napi(js_name = "inspectElements")]
	pub async fn inspect_elements(
		&self,
		app: Option<String>,
		limit: Option<u32>,
		excluded: Option<Vec<String>>,
	) -> napi::Result<AxSnapshot> {
		on_worker_thread("computer-ax-inspect", move || {
			require_accessibility_for_input().map_err(permission_error)?;
			let excluded = excluded.unwrap_or_default();
			let mut snap = ax::inspect_elements(app.as_deref(), limit, &excluded).map_err(ax_error)?;
			enforce_scope_for_snapshot(&mut snap)?;
			Ok(ax_snapshot_to_napi(snap))
		})
		.await
	}

	/// Return the exact inspection requested by id from the native history ring.
	/// Exclusion is re-checked; evicted snapshots fail with
	/// `COMPUTER_ELEMENT_STALE`. Element tokens are inspection-time values, not
	/// live.
	#[napi(js_name = "previousSnapshot")]
	pub fn previous_snapshot(
		&self,
		snapshot_id: u32,
		excluded: Vec<String>,
	) -> napi::Result<AxSnapshot> {
		require_accessibility_for_input().map_err(permission_error)?;
		let snap = ax::previous_snapshot(snapshot_id, &excluded).map_err(ax_error)?;
		Ok(ax_snapshot_to_napi(snap))
	}

	/// Read-only live re-resolution of exactly one target: `{snapshotId,
	/// elementId}`, `{ref}`, or a primary-display physical-pixel point `{x, y}`
	/// (converted to logical points natively). Returns a snapshot whose
	/// `elements` holds the single resolved element with its gate `token`.
	#[napi(js_name = "resolveTarget")]
	pub async fn resolve_target(
		&self,
		snapshot_id: Option<u32>,
		element_id: Option<u32>,
		reference: Option<String>,
		x: Option<f64>,
		y: Option<f64>,
		excluded: Option<Vec<String>>,
		capture_id: Option<u32>,
	) -> napi::Result<AxSnapshot> {
		on_worker_thread("computer-ax-resolve", move || {
			require_accessibility_for_input().map_err(permission_error)?;
			let point = match (x, y) {
				(Some(x), Some(y)) => {
					let (display, _) = resolve_frame_display(capture_id)?;
					Some(logical_point(&display, x, y)?)
				},
				(None, None) => None,
				_ => {
					return Err(napi_error(
						"COMPUTER_COORD_INVALID",
						"resolveTarget requires both x and y".to_string(),
					));
				},
			};
			let excluded = excluded.unwrap_or_default();
			let (snap, element) =
				ax::resolve_target(snapshot_id, element_id, reference.as_deref(), point, &excluded)
					.map_err(ax_error)?;
			enforce_scope_for_element(snap.pid, &element)?;
			Ok(single_element_snapshot(snap, element))
		})
		.await
	}

	/// Read-only live inspection of the frontmost app's focused AX element.
	/// Enforces the app exclusion list before any AX read, blocks secure
	/// fields with `COMPUTER_SECURE_FIELD_BLOCKED`, and enforces display scope.
	#[napi(js_name = "focusedElement")]
	pub async fn focused_element(
		&self,
		excluded: Option<Vec<String>>,
	) -> napi::Result<Option<AxSnapshot>> {
		on_worker_thread("computer-ax-focused", move || {
			require_accessibility_for_input().map_err(permission_error)?;
			let excluded = excluded.unwrap_or_default();
			let Some((snap, element)) = ax::focused_element(&excluded).map_err(ax_error)? else {
				return Ok(None);
			};
			enforce_scope_for_element(snap.pid, &element)?;
			Ok(Some(single_element_snapshot(snap, element)))
		})
		.await
	}

	/// Commit a background AX action (`ax_press`, `ax_focus`, `ax_type`) on
	/// an inspected element. Inside one native sequence: supervisor gate, live
	/// re-resolution (exclusion checked before any AX read), gate-token
	/// comparison, lease authorization for the element's app/window (see
	/// [`ComputerGuard`]), and a second token comparison right before the write.
	/// Any failure is zero writes. `guard.tokens[0]` is the token returned by
	/// `resolveTarget`.
	#[napi(js_name = "commitAx")]
	pub async fn commit_ax(
		&self,
		action: String,
		snapshot_id: u32,
		element_id: u32,
		text: Option<String>,
		replace: bool,
		guard: ComputerGuard,
	) -> napi::Result<AxActionResult> {
		on_worker_thread("computer-ax-commit", move || {
			let action = AxCommit::parse(&action, text)?;
			Self::gate_background()?;
			let token = guard.tokens.first().map_or("", String::as_str);
			let (snap, element) =
				ax::resolve_target(Some(snapshot_id), Some(element_id), None, None, &guard.excluded)
					.map_err(ax_error)?;
			enforce_scope_for_element(snap.pid, &element)?;
			if token.is_empty() || element.token != token {
				return Err(target_mismatch());
			}
			let needs = [lease::Need::Target {
				app:    snap.app_id.clone(),
				pid:    snap.pid,
				window: element.window_id,
			}];
			let _sync_after = IndicatorSyncOnDrop;
			let reservation = Self::authorize(&guard, &needs)?;
			indicator::sync();
			let (sid, eid) = (snap.snapshot_id, element.id);
			// Each commit re-resolves the element and re-compares `token`
			// immediately before writing.
			let rec = match action {
				AxCommit::Press => ax::ax_press(sid, eid, token, &guard.excluded),
				AxCommit::Focus => ax::ax_focus(sid, eid, token, &guard.excluded),
				AxCommit::Type(text) => ax::ax_type(sid, eid, &text, replace, token, &guard.excluded),
			}
			.map_err(ax_error)?;
			if let Some(reservation) = reservation {
				let _ = reservation.keep();
			}
			Ok(ax_action_to_napi(rec))
		})
		.await
	}

	/// Acquire a lease for `owner`: the global cross-process `drive` lock when
	/// `drive` is true, else the app (or one window of it) resolved from `app`
	/// (frontmost when omitted). Excluded apps are refused before locking.
	/// Conflicts fail immediately with
	/// `COMPUTER_APP_BUSY`/`COMPUTER_DRIVE_BUSY`.
	#[napi]
	pub fn claim(
		&self,
		owner: String,
		app: Option<String>,
		window_id: Option<u32>,
		drive: bool,
		explicit: bool,
		excluded: Vec<String>,
	) -> napi::Result<String> {
		let result = if drive {
			lease::acquire(&owner, "", 0, None, true, explicit)
		} else {
			let (pid, app_id) = ax::app_identity(app.as_deref(), &excluded).map_err(ax_error)?;
			enforce_scope_for_pid_window(pid, window_id)?;
			lease::acquire(&owner, &app_id, pid, window_id, false, explicit)
		};
		let id = result.map_err(lease_error)?;
		// A kill-switch stop that raced this acquire may already have run the
		// cleanup sweep; never leave a lease behind a latched stop.
		if Supervisor::global().is_suspended() {
			let _ = lease::release(&owner, &id);
			return Err(suspended_error());
		}
		indicator::sync();
		Ok(id)
	}

	/// Reserve leases for `owner` immediately (never waits), e.g. before a
	/// confirm prompt: the app, or one window when `windowId` is set, of each
	/// target pid (resolved natively, exclusion checked), the frontmost app
	/// when `targets` is empty and `drive` is set (keyboard), plus the global
	/// `drive` lease when `drive`. Covering leases `owner` already holds are
	/// reused; a failure releases only what this call acquired. The same
	/// reservation runs inside allow-mode commits.
	#[napi]
	pub fn reserve(
		&self,
		owner: String,
		targets: Vec<ComputerLeaseTarget>,
		drive: bool,
		excluded: Vec<String>,
	) -> napi::Result<ComputerReservation> {
		let mut needs = Vec::with_capacity(targets.len() + 2);
		if targets.is_empty() {
			if !drive {
				return Err(napi_error(
					lease::LEASE_UNAVAILABLE,
					"reserve requires targets or drive".to_string(),
				));
			}
			needs.push(frontmost_need(&excluded)?);
		}
		for target in &targets {
			if target.pid <= 0 {
				return Err(napi_error(
					lease::LEASE_UNAVAILABLE,
					format!("invalid target pid {}", target.pid),
				));
			}
			let (pid, app) =
				ax::app_identity(Some(target.pid.to_string().as_str()), &excluded).map_err(ax_error)?;
			needs.push(lease::Need::Target { app, pid, window: target.window_id });
		}
		if drive {
			needs.push(lease::Need::Drive);
		}
		let (leases, acquired) = Self::reserve_needs(&owner, &needs)?.keep();
		indicator::sync();
		Ok(ComputerReservation { leases, acquired })
	}

	/// Release one lease id held by `owner`. Returns whether it was held.
	#[napi]
	pub fn release(&self, owner: String, id: String) -> bool {
		let released = lease::release(&owner, &id);
		if released {
			indicator::sync();
		}
		released
	}

	/// Release `owner`'s automatic leases, stop its live streams, and on
	/// `dispose` also release explicit claims and tear down any virtual display.
	#[napi]
	pub fn shutdown(&self, owner: String, dispose: bool) {
		WAITS.cancel_owner(&owner);
		capture_stream::stop_owner(&owner);
		lease::clear(Some(&owner), dispose);
		if dispose {
			let _ = virtual_display::stop_with_restorer(
				Some(&owner),
				virtual_display::restore_window_frame,
			);
		}
		indicator::sync();
		if dispose {
			indicator::stop_if_idle();
		}
	}

	/// Start a live in-memory screen capture stream (⑥, macOS 14+).
	#[napi(js_name = "liveStart")]
	pub fn live_start(&self, opts: ComputerLiveStartOptions) -> napi::Result<String> {
		require_screen_recording_for_capture().map_err(permission_error)?;
		if screen::macos_major_version() < 14 {
			return Err(napi_error(
				"COMPUTER_CAPTURE_UNSUPPORTED_OS",
				"live capture requires macOS 14+".to_string(),
			));
		}
		let active_disp = scope::active_display_info().map_err(scope_error)?;
		let excluded = opts.excluded.unwrap_or_default();
		let crop = match (opts.x, opts.y, opts.width, opts.height) {
			(Some(x), Some(y), Some(width), Some(height)) => Some(LogicalCrop { x, y, width, height }),
			_ => None,
		};
		capture_stream::start(
			opts.owner,
			active_disp.display_id,
			crop,
			opts.fps,
			opts.max_duration_secs,
			excluded,
		)
		.map_err(|(code, msg)| napi_error(code, msg))
	}

	/// Read the latest frame from a live stream (no disk I/O).
	#[napi(js_name = "liveFrame")]
	pub fn live_frame(
		&self,
		owner: String,
		stream_id: String,
		since_seq: Option<f64>,
		excluded: Option<Vec<String>>,
	) -> napi::Result<ComputerLiveFrame> {
		let snap = capture_stream::latest_frame(
			&owner,
			&stream_id,
			since_seq.map(|v| v as u64),
			excluded.as_deref(),
		)
		.map_err(|(code, msg)| napi_error(code, msg))?;
		let (
			png,
			width_px,
			height_px,
			scale_x,
			scale_y,
			origin_x,
			origin_y,
			display_epoch,
			capture_id,
		) = match snap.frame {
			Some(f) => (
				Some(Uint8Array::from(f.png)),
				Some(f.display.width_px),
				Some(f.display.height_px),
				Some(f.display.scale_x),
				Some(f.display.scale_y),
				Some(f.display.origin_x),
				Some(f.display.origin_y),
				Some(f.display_epoch as f64),
				Some(f.capture_id),
			),
			None => (None, None, None, None, None, None, None, None, None),
		};
		Ok(ComputerLiveFrame {
			stream_id: snap.stream_id,
			frame_seq: snap.frame_seq as f64,
			unchanged: snap.unchanged,
			active: snap.active,
			stopped_reason: snap.stopped_reason,
			png,
			width_px,
			height_px,
			scale_x,
			scale_y,
			origin_x,
			origin_y,
			display_epoch,
			capture_id,
		})
	}

	/// Stop one live capture stream.
	#[napi(js_name = "liveStop")]
	pub fn live_stop(&self, owner: String, stream_id: String) -> bool {
		capture_stream::stop(&owner, &stream_id)
	}

	/// Read-only live stream status for `screen_stable`/`screen_changed` waits.
	#[napi(js_name = "streamStatus")]
	pub fn stream_status(
		&self,
		owner: String,
		stream_id: String,
		excluded: Option<Vec<String>>,
	) -> napi::Result<ComputerStreamStatus> {
		let st = capture_stream::status(&owner, &stream_id, excluded.as_deref())
			.map_err(|(code, msg)| napi_error(code, msg))?;
		Ok(ComputerStreamStatus {
			stream_id:      st.stream_id,
			frame_seq:      st.frame_seq as f64,
			changed_at_ms:  st.changed_at_ms as f64,
			active:         st.active,
			stopped_reason: st.stopped_reason,
		})
	}

	/// Start virtual display isolation (⑧, opt-in, macOS 14+).
	#[napi(js_name = "isolateStart")]
	pub fn isolate_start(
		&self,
		owner: String,
		journal_dir: Option<String>,
		width: Option<u32>,
		height: Option<u32>,
	) -> napi::Result<ComputerVirtualDisplayStatus> {
		let st = virtual_display::start(
			owner,
			journal_dir.map(std::path::PathBuf::from),
			width.unwrap_or(1280),
			height.unwrap_or(720),
		)
		.map_err(|(code, msg)| napi_error(code, msg))?;
		Ok(ComputerVirtualDisplayStatus {
			active:           st.active,
			display_id:       st.display_id,
			isolated_windows: st.isolated_windows as u32,
			journal_id:       st.journal_id,
			cleanup_failed:   st.cleanup_failed,
		})
	}

	/// Move one non-excluded app window onto the active virtual display after
	/// writing and `fsync`ing its original bounds to the restoration journal.
	#[napi(js_name = "isolateMove")]
	pub fn isolate_move(
		&self,
		owner: String,
		app: Option<String>,
		window_id: Option<u32>,
		excluded: Vec<String>,
	) -> napi::Result<ComputerVirtualDisplayStatus> {
		require_accessibility_for_input().map_err(permission_error)?;
		let Some(vdisplay_id) = virtual_display::active_display_id() else {
			return Err(napi_error(
				"COMPUTER_MODE_RESTRICTED",
				"no active virtual display isolation session".to_string(),
			));
		};
		let (pid, app_id) = ax::app_identity(app.as_deref(), &excluded).map_err(ax_error)?;
		let wins: Vec<_> = ax::all_visible_windows()
			.into_iter()
			.filter(|w| w.pid == pid)
			.collect();
		let target_win = if let Some(wid) = window_id {
			wins
				.into_iter()
				.find(|w| w.window_id == wid)
				.ok_or_else(|| {
					napi_error(
						"COMPUTER_CAPTURE_TARGET_NOT_FOUND",
						format!("window {wid} is not visible for target app"),
					)
				})?
		} else if wins.is_empty() {
			return Err(napi_error(
				"COMPUTER_CAPTURE_TARGET_NOT_FOUND",
				"no visible window for target app".to_string(),
			));
		} else if wins.len() > 1 {
			return Err(napi_error(
				"COMPUTER_WINDOW_AMBIGUOUS",
				"multiple visible windows match target app; pass window_id".to_string(),
			));
		} else {
			wins.into_iter().next().unwrap()
		};
		let needs =
			[lease::Need::Target { app: app_id.clone(), pid, window: Some(target_win.window_id) }];
		let _sync_after = IndicatorSyncOnDrop;
		let reservation = Self::reserve_needs(&owner, &needs)?;
		indicator::sync();
		let orig_display_id = display::list_displays()
			.iter()
			.find(|d| {
				let g = DisplayGeometry::from(*d);
				scope::window_in_scope(target_win.bounds, &[g], &d.uuid)
			})
			.map_or(0, |d| d.display_id);
		virtual_display::record_before_move(virtual_display::IsolatedWindowEntry {
			pid,
			app_id,
			window_id: target_win.window_id,
			orig_x: target_win.bounds.x,
			orig_y: target_win.bounds.y,
			orig_width: target_win.bounds.width,
			orig_height: target_win.bounds.height,
			orig_display_id,
		})
		.map_err(|(code, msg)| napi_error(code, msg))?;
		let (vx, vy) = virtual_display::display_origin(vdisplay_id);
		let moved = ax::set_window_frame(
			pid,
			target_win.window_id,
			vx + 20.0,
			vy + 20.0,
			target_win.bounds.width,
			target_win.bounds.height,
		)
		.map_err(|err| napi_error("COMPUTER_VIRTUAL_DISPLAY_FAILED", err))?;
		if !moved {
			return Err(napi_error(
				"COMPUTER_CAPTURE_TARGET_NOT_FOUND",
				"target window disappeared before moving to virtual display".to_string(),
			));
		}
		let _ = reservation.keep();
		Ok(self.isolate_status())
	}

	/// Restore isolated windows and destroy the active virtual display.
	#[napi(js_name = "isolateStop")]
	pub fn isolate_stop(&self, owner: Option<String>) -> ComputerRestoreReport {
		let rep = virtual_display::stop_with_restorer(
			owner.as_deref(),
			virtual_display::restore_window_frame,
		);
		ComputerRestoreReport {
			restored: rep.restored as u32,
			missing:  rep.missing as u32,
			failed:   rep.failed as u32,
		}
	}

	/// Current virtual display isolation status.
	#[napi(js_name = "isolateStatus")]
	pub fn isolate_status(&self) -> ComputerVirtualDisplayStatus {
		let st = virtual_display::status();
		ComputerVirtualDisplayStatus {
			active:           st.active,
			display_id:       st.display_id,
			isolated_windows: st.isolated_windows as u32,
			journal_id:       st.journal_id,
			cleanup_failed:   st.cleanup_failed,
		}
	}

	/// Recover orphaned isolation journals left by crashed processes.
	#[napi(js_name = "recoverIsolatedWindows")]
	pub fn recover_isolated_windows(&self, journal_dir: Option<String>) -> ComputerRestoreReport {
		let dir =
			journal_dir.map_or_else(virtual_display::default_journal_dir, std::path::PathBuf::from);
		let rep =
			virtual_display::recover_orphaned_journals(&dir, virtual_display::restore_window_frame);
		ComputerRestoreReport {
			restored: rep.restored as u32,
			missing:  rep.missing as u32,
			failed:   rep.failed as u32,
		}
	}

	/// List all online physical displays (⑪ M1, no TCC permissions required).
	#[napi(js_name = "listDisplays")]
	pub fn list_displays(&self) -> Vec<ComputerDisplayInfo> {
		display::list_displays()
			.into_iter()
			.map(|d| ComputerDisplayInfo {
				index:      d.index,
				uuid:       d.uuid,
				display_id: d.display_id,
				origin_x:   d.origin_x,
				origin_y:   d.origin_y,
				width_pt:   d.width_pt,
				height_pt:  d.height_pt,
				width_px:   d.width_px,
				height_px:  d.height_px,
				scale_x:    d.scale_x,
				scale_y:    d.scale_y,
				main:       d.main,
				builtin:    d.builtin,
				mirrored:   d.mirrored,
				position:   d.position,
				name:       d.name,
			})
			.collect()
	}

	/// Current process-global display scope status (⑪ M2).
	#[napi(js_name = "displayScopeStatus")]
	pub fn display_scope_status(&self) -> ComputerDisplayScopeStatus {
		let (snap, scoped, _) = scope::refresh_and_get();
		ComputerDisplayScopeStatus {
			status:     snap.status_str().to_string(),
			uuid:       snap.uuid().map(str::to_string),
			display_id: scoped.as_ref().map(|d| d.display_id),
			index:      scoped.as_ref().map(|d| d.index),
			generation: snap.generation() as f64,
		}
	}

	/// Set or clear the process-global display scope (⑪ M2).
	/// Mutually exclusive with virtual display isolation (M4).
	#[napi(js_name = "setDisplayScope")]
	pub fn set_display_scope(
		&self,
		uuid: Option<String>,
		owner: Option<String>,
	) -> napi::Result<ComputerDisplayScopeStatus> {
		if uuid.is_some() && virtual_display::active_display_id().is_some() {
			return Err(napi_error(
				"COMPUTER_MODE_RESTRICTED",
				"cannot set display scope while virtual display isolation is active".to_string(),
			));
		}
		let (snap, scoped) =
			scope::set_scope(uuid, owner).map_err(|(code, msg)| napi_error(code, msg))?;
		// M2 transition cleanup: clear frame registry, AX snapshots, streams, auto
		// leases.
		FRAME_REGISTRY.lock().clear();
		ax::clear_snapshot_history();
		capture_stream::stop_all();
		lease::clear(None, false);
		indicator::sync();
		Ok(ComputerDisplayScopeStatus {
			status:     snap.status_str().to_string(),
			uuid:       snap.uuid().map(str::to_string),
			display_id: scoped.as_ref().map(|d| d.display_id),
			index:      scoped.as_ref().map(|d| d.index),
			generation: snap.generation() as f64,
		})
	}

	/// Configure the overlay indicator helper (⑩ M6).
	#[napi(js_name = "configureIndicator")]
	pub fn configure_indicator(&self, enabled: bool, command: Option<Vec<String>>) {
		indicator::configure(enabled, command);
		indicator::sync();
	}

	/// Read-only overlay indicator status (⑩ M6).
	#[napi(js_name = "indicatorStatus")]
	pub fn indicator_status(&self) -> ComputerIndicatorStatus {
		let st = indicator::status();
		ComputerIndicatorStatus {
			state:             st.state,
			active_count:      st.active_count as u32,
			browser_pid_count: st.browser_pid_count as u32,
			helper_pid:        st.helper_pid,
		}
	}

	/// Register a headed browser PID for active indicator derivation and scoping
	/// (R7).
	#[napi(js_name = "registerBrowserPid")]
	pub fn register_browser_pid(&self, pid: i32) -> napi::Result<String> {
		let id = indicator::register_browser_pid(pid).map_err(|(code, msg)| napi_error(code, msg))?;
		indicator::sync();
		Ok(id)
	}

	/// Unregister a previously registered browser PID (R7: idempotent).
	#[napi(js_name = "unregisterBrowserPid")]
	pub fn unregister_browser_pid(&self, id: String) -> bool {
		let removed = indicator::unregister_browser_pid(&id);
		if removed {
			indicator::sync();
		}
		removed
	}

	/// Gate for headed and connected browser actions (R8, R9, criterion 49).
	///
	/// Checks `accessibility_granted()` without ever opening System Settings
	/// prompts, starts the kill-switch listener when granted, and evaluates the
	/// pure `scope::browser_gate_verdict`.
	#[napi(js_name = "browserGate")]
	pub fn browser_gate(
		&self,
		id: Option<String>,
		strict_listener: Option<bool>,
	) -> napi::Result<()> {
		if accessibility_granted() {
			hotkey::start();
		}
		let sup = Supervisor::global().status();
		let listener_live = sup.hotkey_live && sup.heartbeat_fresh;
		let (scope_snap, _, displays) = scope::refresh_and_get();
		let geoms: Vec<DisplayGeometry> = displays.iter().map(DisplayGeometry::from).collect();
		let (registered, windows) = match id.as_deref() {
			Some(reg_id) => match indicator::resolve_registered_browser_pid(reg_id) {
				Some(pid) => (true, ax::visible_windows_for_pid(pid)),
				None => (true, Vec::new()),
			},
			None => (false, Vec::new()),
		};
		scope::browser_gate_verdict(
			sup.suspended,
			listener_live,
			strict_listener.unwrap_or(true),
			&scope_snap,
			registered,
			&windows,
			&geoms,
		)
		.map_err(|err| napi_error(err.code(), err.message().to_string()))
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
		let resolved_preview = open_target::resolve_target(&target).map_err(open_error)?;
		// R4 + R11: pre-flight display scope check before any side effects (also
		// applies to dry_run).
		let (scope_snap, _, displays) = scope::refresh_and_get();
		if !matches!(scope_snap, ScopeSnapshot::None) {
			let geoms: Vec<DisplayGeometry> = displays.iter().map(DisplayGeometry::from).collect();
			let (kind, running, windows) = match &resolved_preview {
				OpenTarget::Link(_) => (OpenKind::Link, false, Vec::new()),
				OpenTarget::Folder(_) => (OpenKind::Folder, false, Vec::new()),
				OpenTarget::App(path) => {
					let query = path.to_string_lossy();
					match ax::app_identity(Some(query.as_ref()), &[]) {
						Ok((pid, _)) => (OpenKind::App, true, ax::visible_windows_for_pid(pid)),
						Err(_) => (OpenKind::App, false, Vec::new()),
					}
				},
			};
			scope::open_verdict(kind, running, &windows, &geoms, &scope_snap).map_err(scope_error)?;
		}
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
		indicator::sync();
	}

	/// User-only reset of process-global kill-switch suspension and transient
	/// user-takeover state. Never wire this into the model-facing `computer`
	/// tool schema or generic tool dispatch.
	#[napi(js_name = "resetSupervisor")]
	pub fn reset_supervisor(&self) -> ComputerSupervisorStatus {
		Supervisor::global().reset();
		hotkey::reset_arbiter();
		indicator::sync();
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

	/// Confirm/lane guards (`leases` present) must cover `needs` with exactly
	/// those ids; allow guards (`leases` absent) reserve them here. The
	/// returned reservation releases its new leases when dropped; call `keep`
	/// once the write succeeded.
	fn authorize(
		guard: &ComputerGuard,
		needs: &[lease::Need],
	) -> napi::Result<Option<lease::Reservation>> {
		if let Some(ids) = &guard.leases {
			return if lease::validate_all(&guard.owner, ids, needs) {
				Ok(None)
			} else {
				Err(lease_invalid())
			};
		}
		let reservation = Self::reserve_needs(&guard.owner, needs)?;
		if lease::validate_all(&guard.owner, reservation.leases(), needs) {
			Ok(Some(reservation))
		} else {
			Err(lease_invalid())
		}
	}

	/// Shared by `reserve` and allow-mode commits.
	fn reserve_needs(owner: &str, needs: &[lease::Need]) -> napi::Result<lease::Reservation> {
		let reservation = lease::reserve(owner, needs).map_err(lease_error)?;
		// A kill-switch stop that raced this reserve may already have run the
		// cleanup sweep; dropping the reservation releases its new leases.
		if Supervisor::global().is_suspended() {
			return Err(suspended_error());
		}
		Ok(reservation)
	}

	/// Guarded HID input. Refuses without a guard; otherwise re-resolves every
	/// pointer point (exclusion enforced natively, hit-test token must equal
	/// `guard.tokens[i]`) or, for keyboard input, the non-excluded frontmost
	/// app, authorizes the `drive` lease plus those app/window leases (see
	/// [`ComputerGuard`]), then re-resolves once more and refuses if any target
	/// or token changed. Zero input on any failure.
	// ponytail: the hit-test and the HID post are separate calls, so a target
	// swapped in between is not caught; tighten when an AX-level post exists.
	fn execute(
		expected_epoch: Option<f64>,
		action: InputAction,
		guard: Option<ComputerGuard>,
	) -> napi::Result<()> {
		let guard = guard.ok_or_else(|| {
			napi_error("COMPUTER_GUARD_REQUIRED", "input requires a commit guard".to_string())
		})?;
		require_permissions_for_input().map_err(permission_error)?;
		hotkey::start();
		let (display, frame_epoch) = resolve_frame_display(guard.capture_id)?;
		let points = action_points(&action);
		let needs = input_needs(&display, &points, &guard)?;
		let _sync_after = IndicatorSyncOnDrop;
		let reservation = Self::authorize(&guard, &needs)?;
		indicator::sync();
		if input_needs(&display, &points, &guard)? != needs {
			return Err(target_mismatch());
		}
		Self::dispatch(expected_epoch, &action, &display, frame_epoch, &|| false)?;
		if let Some(reservation) = reservation {
			let _ = reservation.keep();
		}
		Ok(())
	}

	fn dispatch(
		expected_epoch: Option<f64>,
		action: &InputAction,
		display: &NormalizedDisplay,
		frame_epoch: u64,
		aborted: &dyn Fn() -> bool,
	) -> napi::Result<()> {
		let display_ctx = CapturedDisplayContext { epoch: frame_epoch };
		let mut controller = guarded_controller().map_err(permission_error)?;
		let cancel = || {
			let sup = Supervisor::global();
			sup.is_suspended() || sup.is_user_takeover() || aborted()
		};
		execute_input(
			action,
			Supervisor::global(),
			&MacPermissionGate,
			&display_ctx,
			expected_epoch.map(epoch_from_f64),
			display,
			&mut controller,
			&cancel,
		)
		.map_err(exec_error)
	}
}

/// RAII helper declared before a `lease::Reservation` so it drops *after*
/// any rolled-back leases are released, keeping overlay indicators in sync on
/// both success and error paths.
struct IndicatorSyncOnDrop;

impl Drop for IndicatorSyncOnDrop {
	fn drop(&mut self) {
		indicator::sync();
	}
}

/// Upper bound for a single native `wait`.
const MAX_WAIT_MS: u64 = 60_000;
/// Pre-registration cancels kept at most this long / this many.
const TOMBSTONE_TTL: Duration = Duration::from_millis(MAX_WAIT_MS);
const MAX_TOMBSTONES: usize = 256;

static WAITS: LazyLock<WaitRegistry> = LazyLock::new(WaitRegistry::default);

struct WaitEntry {
	flag:   Arc<AtomicBool>,
	/// `false` for a cancel that arrived before its wait registered.
	active: bool,
	at:     Instant,
}

/// Cancellation flags for in-flight waits, keyed by `"<owner>:<unique>"`.
#[derive(Default)]
struct WaitRegistry {
	entries: Mutex<HashMap<String, WaitEntry>>,
}

impl WaitRegistry {
	fn register(&self, id: String) -> Result<WaitTicket<'_>, String> {
		if !id
			.split_once(':')
			.is_some_and(|(owner, rest)| !owner.is_empty() && !rest.is_empty())
		{
			return Err(format!("cancelId must be '<owner>:<unique>', got '{id}'"));
		}
		let mut entries = self.entries.lock();
		prune(&mut entries);
		let flag = match entries.get_mut(&id) {
			Some(entry) if entry.active => {
				return Err(format!("cancelId '{id}' is already in flight"));
			},
			Some(entry) => {
				entry.active = true;
				Arc::clone(&entry.flag)
			},
			None => {
				let flag = Arc::new(AtomicBool::new(false));
				entries.insert(id.clone(), WaitEntry {
					flag:   Arc::clone(&flag),
					active: true,
					at:     Instant::now(),
				});
				flag
			},
		};
		Ok(WaitTicket { registry: self, id, flag })
	}

	fn cancel(&self, id: &str) {
		let mut entries = self.entries.lock();
		if let Some(entry) = entries.get(id) {
			entry.flag.store(true, Ordering::Release);
			return;
		}
		prune(&mut entries);
		// ponytail: over the cap, early cancels are dropped; the wait still ends
		// by its 60s cap, shutdown, or supervisor stop.
		if entries.values().filter(|e| !e.active).count() < MAX_TOMBSTONES {
			entries.insert(id.to_string(), WaitEntry {
				flag:   Arc::new(AtomicBool::new(true)),
				active: false,
				at:     Instant::now(),
			});
		}
	}

	fn cancel_owner(&self, owner: &str) {
		let prefix = format!("{owner}:");
		let mut entries = self.entries.lock();
		entries.retain(|id, entry| {
			if !id.starts_with(&prefix) {
				return true;
			}
			entry.flag.store(true, Ordering::Release);
			entry.active
		});
	}
}

/// Drop expired pre-registration cancels.
fn prune(entries: &mut HashMap<String, WaitEntry>) {
	entries.retain(|_, e| e.active || e.at.elapsed() < TOMBSTONE_TTL);
}

/// Registration of one in-flight wait; unregisters on drop.
struct WaitTicket<'a> {
	registry: &'a WaitRegistry,
	id:       String,
	flag:     Arc<AtomicBool>,
}

impl WaitTicket<'_> {
	fn is_cancelled(&self) -> bool {
		self.flag.load(Ordering::Acquire)
	}
}

impl Drop for WaitTicket<'_> {
	fn drop(&mut self) {
		let mut entries = self.registry.entries.lock();
		if entries
			.get(&self.id)
			.is_some_and(|e| Arc::ptr_eq(&e.flag, &self.flag))
		{
			entries.remove(&self.id);
		}
	}
}

/// Background AX commit kind parsed from the JS `action` string.
enum AxCommit {
	Press,
	Focus,
	Type(String),
}

impl AxCommit {
	fn parse(action: &str, text: Option<String>) -> napi::Result<Self> {
		match (action, text) {
			("ax_press", _) => Ok(Self::Press),
			("ax_focus", _) => Ok(Self::Focus),
			("ax_type", Some(text)) => Ok(Self::Type(text)),
			("ax_type", None) => {
				Err(napi_error("COMPUTER_AX_FAILED", "commitAx ax_type requires text".to_string()))
			},
			(other, _) => Err(napi_error(
				"COMPUTER_AX_FAILED",
				format!("unknown commitAx action '{other}'; expected ax_press, ax_focus, or ax_type"),
			)),
		}
	}
}

#[cfg(test)]
#[test]
fn parses_tool_ax_actions() {
	assert!(matches!(AxCommit::parse("ax_press", None), Ok(AxCommit::Press)));
	assert!(matches!(AxCommit::parse("ax_focus", None), Ok(AxCommit::Focus)));
	assert!(
		matches!(AxCommit::parse("ax_type", Some("abc".into())), Ok(AxCommit::Type(s)) if s == "abc")
	);
	assert!(AxCommit::parse("ax_type", None).is_err());
	assert!(AxCommit::parse("type", Some("abc".into())).is_err());
}

/// Run blocking native work on its own OS thread and await the result, so
/// independent lanes progress concurrently without occupying the JS thread or
/// the shared libuv pool.
async fn on_worker_thread<T, F>(name: &str, work: F) -> napi::Result<T>
where
	T: Send + 'static,
	F: FnOnce() -> napi::Result<T> + Send + 'static,
{
	let (tx, rx) = tokio::sync::oneshot::channel();
	std::thread::Builder::new()
		.name(name.to_string())
		.spawn(move || {
			let _ = tx.send(work());
		})
		.map_err(|err| {
			napi_error("COMPUTER_AX_FAILED", format!("worker thread spawn failed: {err}"))
		})?;
	rx.await.map_err(|_| {
		napi_error("COMPUTER_AX_FAILED", "worker thread exited without a result".to_string())
	})?
}

/// Screenshot-space points a pointer action touches (start, then drag end).
fn action_points(action: &InputAction) -> Vec<(f64, f64)> {
	match *action {
		InputAction::Click { x, y, .. }
		| InputAction::DoubleClick { x, y, .. }
		| InputAction::Move { x, y }
		| InputAction::Scroll { x, y, .. } => vec![(x, y)],
		InputAction::Drag { x, y, to_x, to_y, .. } => vec![(x, y), (to_x, to_y)],
		InputAction::Type { .. } | InputAction::Keypress { .. } | InputAction::Wait { .. } => {
			Vec::new()
		},
	}
}

/// Resolve the coordinate frame + epoch for either an explicit `capture_id`
/// (validated against `FRAME_REGISTRY`, active display, and window bounds) or
/// the currently active/scoped display. Shared by `resolveTarget` and
/// `execute`.
fn resolve_frame_display(capture_id: Option<u32>) -> napi::Result<(NormalizedDisplay, u64)> {
	let active_disp = scope::active_display_info().map_err(scope_error)?;
	if let Some(cid) = capture_id {
		let reg = FRAME_REGISTRY.lock().get(cid).ok_or_else(|| {
			napi_error(
				"COMPUTER_DISPLAY_STALE",
				"capture_id is stale or evicted; capture a fresh screenshot".to_string(),
			)
		})?;
		if reg.display_id != active_disp.display_id {
			return Err(napi_error(
				"COMPUTER_DISPLAY_STALE",
				"capture_id belongs to a different display; capture a fresh screenshot".to_string(),
			));
		}
		if let FrameKind::Window { window_id, origin_x, origin_y, width, height } = reg.kind {
			let Some(live) = ax::window_bounds_by_id(window_id) else {
				return Err(napi_error(
					"COMPUTER_DISPLAY_STALE",
					"captured window is no longer visible".to_string(),
				));
			};
			if (live.x - origin_x).abs() > 1.0
				|| (live.y - origin_y).abs() > 1.0
				|| (live.width - width).abs() > 1.0
				|| (live.height - height).abs() > 1.0
			{
				return Err(napi_error(
					"COMPUTER_DISPLAY_STALE",
					"captured window moved or resized; capture a fresh screenshot".to_string(),
				));
			}
		}
		Ok((reg.display, reg.display_epoch))
	} else {
		let norm = active_disp.to_normalized();
		Ok((norm, display_epoch(&norm)))
	}
}

/// Enforce active display scope (⑪) on an AX snapshot: fail closed on Lost or
/// out-of-scope app, and filter elements to those inside the scoped monitor.
fn enforce_scope_for_snapshot(snap: &mut AxSnapshotRecord) -> napi::Result<()> {
	let (sc, _, displays) = scope::refresh_and_get();
	match &sc {
		ScopeSnapshot::None => Ok(()),
		ScopeSnapshot::Lost { .. } => Err(scope_error(scope::ScopeError::ScopeLost)),
		ScopeSnapshot::Active { uuid, .. } => {
			let geoms: Vec<DisplayGeometry> = displays.iter().map(DisplayGeometry::from).collect();
			let wins = ax::visible_windows_for_pid(snap.pid);
			scope::pid_windows_verdict(&wins, &geoms, &sc).map_err(scope_error)?;
			snap.elements.retain(|el| {
				let elem_rect = scope::Rect::new(el.x, el.y, el.width, el.height);
				let win_rect = el.window_id.and_then(ax::window_bounds_by_id);
				scope::element_in_scope(elem_rect, win_rect, &geoms, uuid)
			});
			Ok(())
		},
	}
}

/// Enforce active display scope (⑪) on a single resolved AX element.
fn enforce_scope_for_element(pid: i32, el: &AxElementRecord) -> napi::Result<()> {
	let (sc, _, displays) = scope::refresh_and_get();
	match &sc {
		ScopeSnapshot::None => Ok(()),
		ScopeSnapshot::Lost { .. } => Err(scope_error(scope::ScopeError::ScopeLost)),
		ScopeSnapshot::Active { uuid, .. } => {
			let geoms: Vec<DisplayGeometry> = displays.iter().map(DisplayGeometry::from).collect();
			let elem_rect = scope::Rect::new(el.x, el.y, el.width, el.height);
			let win_rect = el.window_id.and_then(ax::window_bounds_by_id);
			if elem_rect.is_valid() {
				if !scope::element_in_scope(elem_rect, win_rect, &geoms, uuid) {
					return Err(scope_error(scope::ScopeError::OutOfScope));
				}
				Ok(())
			} else {
				let wins = ax::visible_windows_for_pid(pid);
				scope::pid_windows_verdict(&wins, &geoms, &sc).map_err(scope_error)
			}
		},
	}
}

/// Enforce active display scope (⑪) on a PID (or specific `window_id`).
fn enforce_scope_for_pid_window(pid: i32, window_id: Option<u32>) -> napi::Result<()> {
	let (sc, _, displays) = scope::refresh_and_get();
	match &sc {
		ScopeSnapshot::None => Ok(()),
		ScopeSnapshot::Lost { .. } => Err(scope_error(scope::ScopeError::ScopeLost)),
		ScopeSnapshot::Active { uuid, .. } => {
			let geoms: Vec<DisplayGeometry> = displays.iter().map(DisplayGeometry::from).collect();
			if let Some(wid) = window_id {
				let Some(win) = ax::window_bounds_by_id(wid) else {
					return Err(scope_error(scope::ScopeError::OutOfScope));
				};
				if !scope::window_in_scope(win, &geoms, uuid) {
					return Err(scope_error(scope::ScopeError::OutOfScope));
				}
				Ok(())
			} else {
				let wins = ax::visible_windows_for_pid(pid);
				scope::pid_windows_verdict(&wins, &geoms, &sc).map_err(scope_error)
			}
		},
	}
}

/// The non-excluded frontmost app, which keyboard input lands in.
fn frontmost_need(excluded: &[String]) -> napi::Result<lease::Need> {
	let (pid, app) = ax::app_identity(None, excluded).map_err(ax_error)?;
	enforce_scope_for_pid_window(pid, None)?;
	Ok(lease::Need::Target { app, pid, window: None })
}

/// Leases HID input requires: the app/window hit-tested under each pointer
/// point (its token must equal `guard.tokens[i]`), or the frontmost app for
/// keyboard input, plus the global `drive` lease.
fn input_needs(
	display: &NormalizedDisplay,
	points: &[(f64, f64)],
	guard: &ComputerGuard,
) -> napi::Result<Vec<lease::Need>> {
	let mut needs = if points.is_empty() {
		vec![frontmost_need(&guard.excluded)?]
	} else {
		if guard.tokens.len() != points.len() {
			return Err(target_mismatch());
		}
		let mut needs = Vec::with_capacity(points.len() + 1);
		for (&(x, y), expected) in points.iter().zip(&guard.tokens) {
			let point = logical_point(display, x, y)?;
			let (snap, element) =
				ax::resolve_target(None, None, None, Some(point), &guard.excluded).map_err(ax_error)?;
			if expected.is_empty() || &element.token != expected {
				return Err(target_mismatch());
			}
			needs.push(lease::Need::Target {
				app:    snap.app_id,
				pid:    snap.pid,
				window: element.window_id,
			});
		}
		needs
	};
	needs.push(lease::Need::Drive);
	Ok(needs)
}

fn logical_point(display: &NormalizedDisplay, x: f64, y: f64) -> napi::Result<(f64, f64)> {
	display
		.to_logical_point(x, y)
		.map(|p| (p.x, p.y))
		.map_err(coord_error)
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
fn coord_error(err: CoordError) -> napi::Error {
	napi_error("COMPUTER_COORD_INVALID", err.to_string())
}
fn target_mismatch() -> napi::Error {
	napi_error(
		"COMPUTER_TARGET_MISMATCH",
		"live target no longer matches the gated target".to_string(),
	)
}
fn lease_invalid() -> napi::Error {
	napi_error(
		lease::LEASE_UNAVAILABLE,
		"guard leases do not cover the target for this owner".to_string(),
	)
}
fn lease_error(code: &'static str) -> napi::Error {
	napi_error(code, "lease could not be acquired".to_string())
}
fn suspended_error() -> napi::Error {
	napi_error("COMPUTER_SUSPENDED", "computer control is suspended by the kill-switch".to_string())
}

fn ax_snapshot_to_napi(snap: AxSnapshotRecord) -> AxSnapshot {
	AxSnapshot {
		snapshot_id:   snap.snapshot_id,
		app_name:      snap.app_name,
		app_id:        snap.app_id,
		bundle_id:     snap.bundle_id,
		window_titles: Some(snap.window_titles),
		pid:           snap.pid,
		truncated:     snap.truncated,
		elements:      snap.elements.into_iter().map(ax_element_to_napi).collect(),
	}
}

fn single_element_snapshot(mut snap: AxSnapshotRecord, element: AxElementRecord) -> AxSnapshot {
	snap.elements = vec![element];
	ax_snapshot_to_napi(snap)
}

fn ax_element_to_napi(el: AxElementRecord) -> AxElement {
	AxElement {
		id:            el.id,
		reference:     el.reference,
		selector:      el.selector,
		token:         el.token,
		window_id:     el.window_id,
		surface_only:  el.surface_only,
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

fn scope_error(err: scope::ScopeError) -> napi::Error {
	napi_error(err.code(), err.message().to_string())
}

fn napi_error(code: &'static str, reason: String) -> napi::Error {
	napi::Error::new(napi::Status::GenericFailure, format!("{code}: {reason}"))
}

#[cfg(test)]
mod wait_tests {
	use super::*;

	fn len(reg: &WaitRegistry) -> usize {
		reg.entries.lock().len()
	}

	#[test]
	fn cancel_aborts_in_flight_wait_and_cleans_up() {
		let reg = WaitRegistry::default();
		std::thread::scope(|s| {
			let ticket = reg.register("o:1".into()).unwrap();
			let waiter = s.spawn(move || {
				let start = Instant::now();
				while !ticket.is_cancelled() && start.elapsed() < Duration::from_secs(5) {
					std::thread::sleep(Duration::from_millis(5));
				}
				(ticket.is_cancelled(), start.elapsed())
			});
			std::thread::sleep(Duration::from_millis(20));
			reg.cancel("o:1");
			let (cancelled, elapsed) = waiter.join().unwrap();
			assert!(cancelled);
			assert!(elapsed < Duration::from_secs(1));
		});
		assert_eq!(len(&reg), 0);
	}

	#[test]
	fn early_cancel_applies_to_next_registration_only() {
		let reg = WaitRegistry::default();
		reg.cancel("o:1");
		let ticket = reg.register("o:1".into()).unwrap();
		assert!(ticket.is_cancelled());
		drop(ticket);
		assert_eq!(len(&reg), 0);
		assert!(!reg.register("o:1".into()).unwrap().is_cancelled());
	}

	#[test]
	fn rejects_duplicate_and_malformed_ids() {
		let reg = WaitRegistry::default();
		let _held = reg.register("o:1".into()).unwrap();
		assert!(reg.register("o:1".into()).is_err());
		for bad in ["", "o", ":1", "o:"] {
			assert!(reg.register(bad.into()).is_err(), "{bad}");
		}
	}

	#[test]
	fn owner_shutdown_cancels_only_that_owner() {
		let reg = WaitRegistry::default();
		let mine = reg.register("a:1".into()).unwrap();
		let other = reg.register("ab:1".into()).unwrap();
		reg.cancel("a:early");
		reg.cancel_owner("a");
		assert!(mine.is_cancelled());
		assert!(!other.is_cancelled());
		assert!(!reg.entries.lock().contains_key("a:early"));
	}

	#[test]
	fn early_cancels_are_bounded_and_expire() {
		let reg = WaitRegistry::default();
		for i in 0..MAX_TOMBSTONES + 10 {
			reg.cancel(&format!("o:{i}"));
		}
		assert_eq!(len(&reg), MAX_TOMBSTONES);
		let stale = Instant::now().checked_sub(TOMBSTONE_TTL).unwrap();
		reg.entries.lock().values_mut().for_each(|e| e.at = stale);
		reg.cancel("o:fresh");
		assert_eq!(len(&reg), 1);
	}
}
