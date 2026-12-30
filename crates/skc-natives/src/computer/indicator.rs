//! Active control indicator derivation, browser PID registration, and overlay
//! helper registry (⑩ M5–M7, R2, R7, R10).
//!
//! # Principle 1 (Fact-derived indicators)
//! Indicator targets are derived strictly from:
//! `(lease snapshot, browser PID registrations, display scope, supervisor
//! status)`. No API allows TS or the model to highlight arbitrary windows or
//! PIDs.
//!
//! # Trust boundary (R2 / D1 item 9)
//! Indicator helper exclusion relies on kernel `flock` files under a
//! uid-private `0700` directory (`indicator-<pid>.lock`). `flock` does not
//! prove holder PID, so a same-uid process could lock another PID's name and
//! cause `cg_windows()` to skip that PID's windows (letting hit-test fall
//! through). A same-uid process can already modify config and post input
//! directly. // ponytail: replace lock-file PID trust when a kernel holder-PID
//! proof is available.

use std::{
	collections::{HashMap, HashSet},
	fs::{self, File, OpenOptions},
	io::Write,
	os::fd::AsRawFd,
	path::PathBuf,
	process::{Child, ChildStdin, Command, Stdio},
	sync::{
		LazyLock,
		atomic::{AtomicU64, Ordering},
	},
};

use parking_lot::Mutex;
use serde::Serialize;

use crate::computer::{
	display::DisplayInfo,
	scope::{DisplayGeometry, Rect, ScopeSnapshot, window_in_scope},
};

#[cfg(target_os = "macos")]
unsafe extern "C" {
	fn skc_run_indicator_helper() -> i32;
}

/// Blocking entry point for the dedicated `skc computer __indicator` child
/// process. Runs the `AppKit` overlay run loop until stdin EOF or parent exit.
#[cfg(target_os = "macos")]
pub fn run_overlay_helper() -> i32 {
	// SAFETY: intended to run on the main thread of the dedicated helper process.
	unsafe { skc_run_indicator_helper() }
}

pub const MAX_WINDOWS_PER_APP_INDICATOR: usize = 8;

/// Visual state of one indicator overlay item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IndicatorStyle {
	Active,
	Paused,
	ScopeOnly,
}

/// One rectangle to draw in the overlay helper.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct IndicatorItem {
	pub kind:   String, // "window" | "display"
	pub id:     String,
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
	pub style:  IndicatorStyle,
	pub badge:  Option<String>,
}

/// Minimal window descriptor passed to pure indicator derivation.
#[derive(Debug, Clone, PartialEq)]
pub struct VisibleWindow {
	pub pid:       i32,
	pub window_id: u32,
	pub bounds:    Rect,
}

/// Minimal lease summary passed to pure indicator derivation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseIndicatorSource {
	Window { pid: i32, window_id: u32 },
	App { pid: i32 },
	Drive,
}

/// Read-only indicator subsystem status for `/computer status`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndicatorStatus {
	pub state:             String, // "off" | "idle" | "live" | "degraded"
	pub active_count:      usize,
	pub browser_pid_count: usize,
	pub helper_pid:        Option<i32>,
}

/// Pure derivation of indicator rectangles from facts (M5, criterion 41).
#[must_use]
pub fn derive_indicators(
	leases: &[LeaseIndicatorSource],
	browser_pids: &[i32],
	scope: &ScopeSnapshot,
	user_takeover: bool,
	suspended: bool,
	windows: &[VisibleWindow],
	displays: &[DisplayInfo],
) -> Vec<IndicatorItem> {
	let mut items: Vec<IndicatorItem> = Vec::new();
	let geoms: Vec<DisplayGeometry> = displays.iter().map(DisplayGeometry::from).collect();
	let active_scope_uuid = match scope {
		ScopeSnapshot::Active { uuid, .. } => Some(uuid.as_str()),
		_ => None,
	};

	let win_allowed = |w: &VisibleWindow| -> bool {
		if !w.bounds.is_valid() {
			return false;
		}
		match active_scope_uuid {
			Some(uuid) => window_in_scope(w.bounds, &geoms, uuid),
			None => !matches!(scope, ScopeSnapshot::Lost { .. }),
		}
	};

	let style = if user_takeover {
		IndicatorStyle::Paused
	} else {
		IndicatorStyle::Active
	};
	let mut seen_windows: HashSet<u32> = HashSet::new();
	let mut has_drive = false;

	if !suspended {
		// 1. Explicit window leases.
		for src in leases {
			match *src {
				LeaseIndicatorSource::Drive => has_drive = true,
				LeaseIndicatorSource::Window { pid, window_id } => {
					if seen_windows.contains(&window_id) {
						continue;
					}
					if let Some(w) = windows
						.iter()
						.find(|w| w.pid == pid && w.window_id == window_id)
						&& win_allowed(w)
					{
						seen_windows.insert(w.window_id);
						items.push(IndicatorItem {
							kind: "window".into(),
							id: format!("win-{window_id}"),
							x: w.bounds.x,
							y: w.bounds.y,
							width: w.bounds.width,
							height: w.bounds.height,
							style,
							badge: None,
						});
					}
				},
				LeaseIndicatorSource::App { pid } => {
					add_pid_windows(pid, windows, &win_allowed, &mut seen_windows, style, &mut items);
				},
			}
		}

		// 2. Registered headed browser PIDs (deduplicated with leases).
		for &pid in browser_pids {
			add_pid_windows(pid, windows, &win_allowed, &mut seen_windows, style, &mut items);
		}
	}

	// 3. Monitor border for Drive lease or active display scope.
	let monitor_target = match scope {
		ScopeSnapshot::Active { uuid, .. } => displays.iter().find(|d| d.uuid == *uuid),
		ScopeSnapshot::None if has_drive => displays
			.iter()
			.find(|d| d.main)
			.or_else(|| displays.first()),
		_ => None,
	};
	if let Some(disp) = monitor_target {
		let (disp_style, badge) = if has_drive && !suspended {
			(style, Some("SKC 제어 중 · Esc 두 번으로 중지".to_string()))
		} else {
			(IndicatorStyle::ScopeOnly, Some("SKC 제어 범위".to_string()))
		};
		items.push(IndicatorItem {
			kind: "display".into(),
			id: format!("disp-{}", disp.display_id),
			x: disp.origin_x,
			y: disp.origin_y,
			width: disp.width_pt,
			height: disp.height_pt,
			style: disp_style,
			badge,
		});
	}

	items
}

fn add_pid_windows(
	pid: i32,
	windows: &[VisibleWindow],
	win_allowed: &impl Fn(&VisibleWindow) -> bool,
	seen_windows: &mut HashSet<u32>,
	style: IndicatorStyle,
	items: &mut Vec<IndicatorItem>,
) {
	let mut added = 0usize;
	for w in windows {
		if w.pid != pid || !win_allowed(w) {
			continue;
		}
		if seen_windows.contains(&w.window_id) {
			continue;
		}
		if added >= MAX_WINDOWS_PER_APP_INDICATOR {
			break;
		}
		seen_windows.insert(w.window_id);
		added += 1;
		items.push(IndicatorItem {
			kind: "window".into(),
			id: format!("win-{}", w.window_id),
			x: w.bounds.x,
			y: w.bounds.y,
			width: w.bounds.width,
			height: w.bounds.height,
			style,
			badge: None,
		});
	}
}

/// Check whether a process PID is currently alive (`kill(pid, 0) == 0` or
/// `EPERM`).
#[must_use]
pub fn is_pid_alive(pid: i32) -> bool {
	if pid <= 0 {
		return false;
	}
	// SAFETY: signal 0 only checks existence without delivering a signal.
	let rc = unsafe { libc::kill(pid, 0) };
	if rc == 0 {
		return true;
	}
	std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

static NEXT_BROWSER_REG_ID: AtomicU64 = AtomicU64::new(1);
static BROWSER_PIDS: LazyLock<Mutex<HashMap<String, i32>>> =
	LazyLock::new(|| Mutex::new(HashMap::new()));
static HELPER_PIDS: LazyLock<Mutex<HashSet<i32>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// Register a headed browser PID (R7, R10, criterion 41).
/// Rejects `pid <= 0`, own PID, indicator helper PIDs, and dead PIDs.
pub fn register_browser_pid(pid: i32) -> Result<String, (&'static str, String)> {
	let self_pid = std::process::id() as i32;
	if pid <= 0 || pid == self_pid || is_indicator_pid(pid) || !is_pid_alive(pid) {
		return Err((
			"COMPUTER_TARGET_UNVERIFIABLE",
			"cannot register invalid, self, indicator, or dead browser pid".to_string(),
		));
	}
	let id = format!("breg-{}", NEXT_BROWSER_REG_ID.fetch_add(1, Ordering::Relaxed));
	BROWSER_PIDS.lock().insert(id.clone(), pid);
	Ok(id)
}

/// Unregister a browser PID registration id (R7: idempotent, no error on
/// unknown).
pub fn unregister_browser_pid(id: &str) -> bool {
	BROWSER_PIDS.lock().remove(id).is_some()
}

/// Look up a registered browser PID, pruning it if the process has died (R10).
#[must_use]
pub fn resolve_registered_browser_pid(id: &str) -> Option<i32> {
	let mut map = BROWSER_PIDS.lock();
	let pid = *map.get(id)?;
	if !is_pid_alive(pid) {
		map.remove(id);
		return None;
	}
	Some(pid)
}

/// Return all live registered browser PIDs, pruning any dead entries (R10).
#[must_use]
pub fn live_browser_pids() -> Vec<i32> {
	let mut map = BROWSER_PIDS.lock();
	map.retain(|_, &mut pid| is_pid_alive(pid));
	map.values().copied().collect()
}

/// Register/unregister an active indicator helper PID for M7 exclusion.
pub fn track_helper_pid(pid: i32) {
	if pid > 0 {
		HELPER_PIDS.lock().insert(pid);
	}
}

pub fn untrack_helper_pid(pid: i32) {
	HELPER_PIDS.lock().remove(&pid);
}

/// Whether `pid` is an active SKC indicator helper process (M7).
#[must_use]
pub fn is_indicator_pid(pid: i32) -> bool {
	HELPER_PIDS.lock().contains(&pid)
}

/// All live indicator helper PIDs to append to SCK `ExceptApps` exclusion
/// lists.
#[must_use]
pub fn live_indicator_pids() -> Vec<i32> {
	let mut set = HELPER_PIDS.lock();
	set.retain(|&pid| is_pid_alive(pid));
	set.iter().copied().collect()
}

/// Helper process state and command configuration.
struct HelperState {
	enabled:    bool,
	degraded:   bool,
	command:    Option<Vec<String>>,
	child:      Option<Child>,
	stdin:      Option<ChildStdin>,
	seq:        u64,
	last_count: usize,
	#[allow(dead_code, reason = "held for RAII flock lifetime until helper teardown")]
	lock_file:  Option<File>,
}

static HELPER: LazyLock<Mutex<HelperState>> = LazyLock::new(|| {
	Mutex::new(HelperState {
		enabled:    true,
		degraded:   false,
		command:    None,
		child:      None,
		stdin:      None,
		seq:        0,
		last_count: 0,
		lock_file:  None,
	})
});

#[derive(Serialize)]
struct HelperFrame<'a> {
	seq:      u64,
	items:    &'a [IndicatorItem],
	identify: Option<bool>,
}

/// Configure whether indicator overlays are enabled and the helper launch argv
/// (e.g. `[process.execPath, argv[1], "computer", "__indicator"]`).
pub fn configure(enabled: bool, command: Option<Vec<String>>) {
	let mut h = HELPER.lock();
	h.enabled = enabled;
	if let Some(cmd) = command
		&& !cmd.is_empty()
	{
		h.command = Some(cmd);
	}
	if !enabled {
		kill_helper_locked(&mut h);
	}
}

/// Send updated indicator items to the overlay helper (spawning lazily when
/// needed).
pub fn push_items(items: &[IndicatorItem], identify: bool) {
	let mut h = HELPER.lock();
	h.last_count = items.len();
	if !h.enabled || h.degraded {
		return;
	}
	if let Some(child) = h.child.as_mut()
		&& matches!(child.try_wait(), Ok(Some(_)))
	{
		kill_helper_locked(&mut h);
	}
	if items.is_empty() && !identify && h.child.is_none() {
		return;
	}
	if h.child.is_none() {
		let Some(cmd) = h.command.clone() else {
			return;
		};
		let mut proc = Command::new(&cmd[0]);
		if cmd.len() > 1 {
			proc.args(&cmd[1..]);
		}
		proc
			.stdin(Stdio::piped())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		if let Ok(mut child) = proc.spawn() {
			let pid = child.id() as i32;
			track_helper_pid(pid);
			h.lock_file = create_indicator_lock_file(pid);
			h.stdin = child.stdin.take();
			h.child = Some(child);
		} else {
			h.degraded = true;
			return;
		}
	}
	h.seq = h.seq.saturating_add(1);
	let frame = HelperFrame { seq: h.seq, items, identify: identify.then_some(true) };
	if let (Some(stdin), Ok(mut line)) = (h.stdin.as_mut(), serde_json::to_string(&frame)) {
		line.push('\n');
		if stdin.write_all(line.as_bytes()).is_err() || stdin.flush().is_err() {
			kill_helper_locked(&mut h);
		}
	}
}

/// Recompute overlay rectangles from live facts (leases, registered browser
/// PIDs, display scope, supervisor status) and push them to the overlay helper.
///
/// Fast-paths to a no-op when disabled, degraded, or unconfigured so headless
/// tests never query CoreGraphics or spawn a helper process.
pub fn sync() {
	sync_with_identify(false);
}

/// Same as [`sync`], optionally flagging an identify flash frame.
pub fn sync_with_identify(identify: bool) {
	let should_sync = {
		let h = HELPER.lock();
		h.enabled && !h.degraded && (h.command.is_some() || h.child.is_some())
	};
	if !should_sync {
		return;
	}
	let leases = crate::computer::lease::indicator_sources();
	let browser_pids = live_browser_pids();
	let sup = crate::computer::supervisor::Supervisor::global().status();
	let (scope_snap, _, displays) = crate::computer::scope::refresh_and_get();
	let windows = if !sup.suspended && (!leases.is_empty() || !browser_pids.is_empty()) {
		crate::computer::ax::all_visible_windows()
	} else {
		Vec::new()
	};
	let items = derive_indicators(
		&leases,
		&browser_pids,
		&scope_snap,
		sup.user_takeover,
		sup.suspended,
		&windows,
		&displays,
	);
	push_items(&items, identify);
}

/// Terminate the overlay helper subprocess if no active indicator items remain
/// (used on session disposal so no idle `AppKit` helper lingers after exit).
pub fn stop_if_idle() {
	let mut h = HELPER.lock();
	if h.last_count == 0 && h.child.is_some() {
		kill_helper_locked(&mut h);
	}
}

/// Fast non-blocking clear for K1 kill-switch cleanup: sends empty frame and
/// terminates the helper if needed so overlays disappear even if JS is wedged.
pub fn clear_for_kill_switch() {
	let mut h = HELPER.lock();
	h.last_count = 0;
	h.seq = h.seq.saturating_add(1);
	let seq = h.seq;
	if let Some(stdin) = h.stdin.as_mut() {
		let _ = writeln!(stdin, "{{\"seq\":{seq},\"items\":[]}}");
		let _ = stdin.flush();
	}
	kill_helper_locked(&mut h);
}

fn kill_helper_locked(h: &mut HelperState) {
	h.stdin = None;
	if let Some(mut child) = h.child.take() {
		let pid = child.id() as i32;
		let _ = child.kill();
		let _ = child.wait();
		untrack_helper_pid(pid);
	}
	h.lock_file = None;
}

fn create_indicator_lock_file(pid: i32) -> Option<File> {
	// SAFETY: `libc::getuid` is always safe to call.
	let uid = unsafe { libc::getuid() };
	let dir = std::env::temp_dir().join(format!("skc-indicator-{uid}"));
	let _ = fs::create_dir_all(&dir);
	let path: PathBuf = dir.join(format!("indicator-{pid}.lock"));
	let file = OpenOptions::new()
		.create(true)
		.truncate(false)
		.read(true)
		.write(true)
		.open(&path)
		.ok()?;
	// SAFETY: valid fd.
	unsafe {
		libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB);
	}
	Some(file)
}

/// Read-only status snapshot for `/computer status`.
#[must_use]
pub fn status() -> IndicatorStatus {
	let h = HELPER.lock();
	let helper_pid = h.child.as_ref().map(|c| c.id() as i32);
	let state = if !h.enabled {
		"off"
	} else if h.degraded {
		"degraded"
	} else if helper_pid.is_some() && h.last_count > 0 {
		"live"
	} else {
		"idle"
	};
	IndicatorStatus {
		state: state.to_string(),
		active_count: h.last_count,
		browser_pid_count: live_browser_pids().len(),
		helper_pid,
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn sample_display() -> DisplayInfo {
		DisplayInfo {
			index:      1,
			uuid:       "main".into(),
			display_id: 1,
			origin_x:   0.0,
			origin_y:   0.0,
			width_pt:   1728.0,
			height_pt:  1117.0,
			width_px:   3456,
			height_px:  2234,
			scale_x:    2.0,
			scale_y:    2.0,
			main:       true,
			builtin:    true,
			mirrored:   false,
			position:   "main".into(),
			name:       None,
		}
	}

	#[test]
	fn derive_indicators_caps_browser_windows_dedups_leases_and_clears_on_suspend() {
		let displays = vec![sample_display()];
		let mut windows = Vec::new();
		for i in 1..=12u32 {
			windows.push(VisibleWindow {
				pid:       500,
				window_id: i,
				bounds:    Rect::new(10.0 * f64::from(i), 20.0, 200.0, 150.0),
			});
		}
		// Window 1 has both a window lease AND browser PID registration -> appears
		// once.
		let leases = vec![LeaseIndicatorSource::Window { pid: 500, window_id: 1 }];
		let items = derive_indicators(
			&leases,
			&[500],
			&ScopeSnapshot::None,
			false,
			false,
			&windows,
			&displays,
		);
		// 1 from lease + up to 8 additional from browser pid (all unique).
		let ids: HashSet<&str> = items.iter().map(|i| i.id.as_str()).collect();
		assert_eq!(ids.len(), items.len(), "no duplicate window indicators");
		assert_eq!(items.len(), 1 + MAX_WINDOWS_PER_APP_INDICATOR);

		// Suspended clears all window indicators.
		let suspended =
			derive_indicators(&leases, &[500], &ScopeSnapshot::None, false, true, &windows, &displays);
		assert!(suspended.is_empty());
	}

	#[test]
	fn register_browser_pid_rejects_invalid_self_helper_and_dead_pids() {
		assert!(register_browser_pid(0).is_err());
		assert!(register_browser_pid(-5).is_err());
		assert!(register_browser_pid(std::process::id() as i32).is_err());
		// Very high PID unlikely to exist.
		assert!(register_browser_pid(999_999).is_err());

		// Helper PID is rejected.
		track_helper_pid(1);
		assert!(register_browser_pid(1).is_err());
		untrack_helper_pid(1);

		// Unregistering unknown id is a no-op (false, no error).
		assert!(!unregister_browser_pid("breg-nonexistent"));
	}

	#[test]
	fn sync_and_push_items_drive_configured_helper_and_stop_when_idle() {
		// Use `/bin/cat` (a silent stdin reader that exits on EOF) as a fake
		// helper so this test verifies process spawn, NDJSON frame delivery,
		// status transition, and idle teardown without launching AppKit UI.
		configure(true, Some(vec!["/bin/cat".to_string()]));
		let item = IndicatorItem {
			kind:   "display".into(),
			id:     "disp-1".into(),
			x:      0.0,
			y:      0.0,
			width:  1728.0,
			height: 1117.0,
			style:  IndicatorStyle::ScopeOnly,
			badge:  Some("SKC 제어 범위".into()),
		};
		push_items(&[item], false);
		let live = status();
		assert_eq!(live.state, "live");
		assert_eq!(live.active_count, 1);
		assert!(live.helper_pid.is_some());

		push_items(&[], false);
		stop_if_idle();
		let idle = status();
		assert_eq!(idle.state, "idle");
		assert_eq!(idle.active_count, 0);
		assert!(idle.helper_pid.is_none());

		// Reset helper config so sibling tests stay clean.
		configure(false, None);
		let mut h = HELPER.lock();
		h.command = None;
		h.enabled = true;
		h.degraded = false;
	}
}
