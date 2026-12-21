//! Opt-in macOS `CGVirtualDisplay` isolation with write-ahead restoration
//! journal (G001 ⑧).
//!
//! # Contract
//! - Disabled by default (`computer.virtualDisplay.enabled = false`).
//! - Runtime lookup via `NSClassFromString` in `virtual_display.m`; returns
//!   `COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE` if classes are absent.
//! - Verifies main display id and display epoch immediately after creation; if
//!   either changed, destroys the virtual display and returns
//!   `COMPUTER_VIRTUAL_DISPLAY_FAILED`.
//! - Every window move writes and `fsync`s the window's original frame to an
//!   `flock`-locked journal under `<isolation_dir>/<uuid>.json` BEFORE moving.
//! - Restoration (`restore_only`) runs before teardown on `isolate_stop`,
//!   dispose, K1 kill-switch cleanup, and orphan crash recovery.

use std::{
	ffi::c_void,
	fs::{self, File, OpenOptions},
	io::Write,
	os::fd::AsRawFd,
	path::{Path, PathBuf},
	sync::{
		LazyLock,
		atomic::{AtomicU64, Ordering},
	},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::computer::{capture::current_display_epoch, scope};

unsafe extern "C" {
	fn skc_vdisplay_available() -> i32;
	fn skc_vdisplay_create(width: u32, height: u32, out_display_id: *mut u32) -> *mut c_void;
	fn skc_vdisplay_destroy(handle: *mut c_void);
}

#[repr(C)]
struct CgPoint {
	x: f64,
	y: f64,
}

#[repr(C)]
struct CgSize {
	width:  f64,
	height: f64,
}

#[repr(C)]
struct CgRect {
	origin: CgPoint,
	size:   CgSize,
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	fn CGMainDisplayID() -> u32;
	fn CGDisplayBounds(display: u32) -> CgRect;
}

/// Logical origin `(x, y)` of a CoreGraphics display id (used when placing
/// isolated windows onto the virtual display).
#[must_use]
pub fn display_origin(display_id: u32) -> (f64, f64) {
	// SAFETY: pure CoreGraphics display geometry query.
	let rect = unsafe { CGDisplayBounds(display_id) };
	(rect.origin.x, rect.origin.y)
}

/// One window recorded in the write-ahead isolation journal before moving.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IsolatedWindowEntry {
	pub pid:             i32,
	pub app_id:          String,
	pub window_id:       u32,
	pub orig_x:          f64,
	pub orig_y:          f64,
	pub orig_width:      f64,
	pub orig_height:     f64,
	pub orig_display_id: u32,
}

/// Persisted write-ahead journal locked by the owning process via `flock`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IsolationJournal {
	pub id:                 String,
	pub virtual_display_id: u32,
	pub entries:            Vec<IsolatedWindowEntry>,
}

/// Summary returned by `restore_only` / `recover_orphaned_journals`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RestoreReport {
	pub restored: usize,
	pub missing:  usize,
	pub failed:   usize,
}

/// Read-only status of the active virtual display.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualDisplayStatus {
	pub active:           bool,
	pub display_id:       Option<u32>,
	pub isolated_windows: usize,
	pub journal_id:       Option<String>,
	pub cleanup_failed:   bool,
}

struct ActiveIsolation {
	owner:        String,
	handle:       usize, // *mut c_void stored as usize for Send
	journal_path: PathBuf,
	_lock_file:   File,
	journal:      IsolationJournal,
}

static NEXT_JOURNAL_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTIVE: LazyLock<Mutex<Option<ActiveIsolation>>> = LazyLock::new(|| Mutex::new(None));
static CLEANUP_FAILED: LazyLock<Mutex<bool>> = LazyLock::new(|| Mutex::new(false));

/// Whether `CGVirtualDisplay` private classes exist in this macOS runtime.
#[must_use]
pub fn is_available() -> bool {
	// SAFETY: pure runtime ObjC class lookup.
	unsafe { skc_vdisplay_available() == 1 }
}

/// Active SKC virtual display id, if any. Used by `display.rs` to exclude it
/// from the physical display list and by `scope.rs` for mutual exclusion.
#[must_use]
pub fn active_display_id() -> Option<u32> {
	ACTIVE.lock().as_ref().map(|a| a.journal.virtual_display_id)
}

/// Current isolation status for `/computer status` and `isolate_status`.
#[must_use]
pub fn status() -> VirtualDisplayStatus {
	let guard = ACTIVE.lock();
	let cleanup_failed = *CLEANUP_FAILED.lock();
	match guard.as_ref() {
		Some(active) => VirtualDisplayStatus {
			active: true,
			display_id: Some(active.journal.virtual_display_id),
			isolated_windows: active.journal.entries.len(),
			journal_id: Some(active.journal.id.clone()),
			cleanup_failed,
		},
		None => VirtualDisplayStatus {
			active: false,
			display_id: None,
			isolated_windows: 0,
			journal_id: None,
			cleanup_failed,
		},
	}
}

/// Default directory for isolation journals: `<agentDir>/computer/isolation`.
#[must_use]
pub fn default_journal_dir() -> PathBuf {
	let home = std::env::var_os("HOME").map_or_else(|| PathBuf::from("/tmp"), PathBuf::from);
	home
		.join(".skc")
		.join("agent")
		.join("computer")
		.join("isolation")
}

/// Start a virtual display and create its `flock`-locked journal.
pub fn start(
	owner: String,
	journal_dir: Option<PathBuf>,
	width: u32,
	height: u32,
) -> Result<VirtualDisplayStatus, (&'static str, String)> {
	// Mutual exclusion with single-monitor display scope (⑪ M4).
	if scope::is_active_or_lost() {
		return Err((
			"COMPUTER_MODE_RESTRICTED",
			"virtual display isolation cannot start while a display scope is active".to_string(),
		));
	}
	if !is_available() {
		return Err((
			"COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE",
			"CGVirtualDisplay is unavailable on this macOS version".to_string(),
		));
	}

	let mut active = ACTIVE.lock();
	if active.is_some() {
		return Err((
			"COMPUTER_MODE_RESTRICTED",
			"a virtual display isolation session is already active".to_string(),
		));
	}

	// SAFETY: pure CoreGraphics query.
	let main_before = unsafe { CGMainDisplayID() };
	let epoch_before = current_display_epoch();

	let mut display_id: u32 = 0;
	// SAFETY: `skc_vdisplay_create` returns a retained ObjC handle or null.
	let handle =
		unsafe { skc_vdisplay_create(width.max(640), height.max(480), &raw mut display_id) };
	if handle.is_null() || display_id == 0 {
		return Err((
			"COMPUTER_VIRTUAL_DISPLAY_FAILED",
			"failed to create CGVirtualDisplay".to_string(),
		));
	}

	// Verify main display id and geometry epoch stayed invariant.
	// SAFETY: pure CoreGraphics display query.
	let main_after = unsafe { CGMainDisplayID() };
	let epoch_after = current_display_epoch();
	if main_after != main_before || epoch_after != epoch_before {
		// SAFETY: releasing the handle we just created.
		unsafe { skc_vdisplay_destroy(handle) };
		return Err((
			"COMPUTER_VIRTUAL_DISPLAY_FAILED",
			"virtual display altered primary display geometry; rolled back immediately".to_string(),
		));
	}

	let dir = journal_dir.unwrap_or_else(default_journal_dir);
	if let Err(err) = fs::create_dir_all(&dir) {
		// SAFETY: releasing the handle we just created.
		unsafe { skc_vdisplay_destroy(handle) };
		return Err(("COMPUTER_VIRTUAL_DISPLAY_FAILED", format!("journal dir failed: {err}")));
	}

	let id =
		format!("iso-{}-{}", std::process::id(), NEXT_JOURNAL_SEQ.fetch_add(1, Ordering::Relaxed));
	let journal_path = dir.join(format!("{id}.json"));
	let journal = IsolationJournal {
		id:                 id.clone(),
		virtual_display_id: display_id,
		entries:            vec![],
	};

	let lock_file = match write_and_lock_journal(&journal_path, &journal) {
		Ok(f) => f,
		Err(err) => {
			// SAFETY: releasing the handle we just created.
			unsafe { skc_vdisplay_destroy(handle) };
			return Err(("COMPUTER_VIRTUAL_DISPLAY_FAILED", err));
		},
	};

	*CLEANUP_FAILED.lock() = false;
	*active = Some(ActiveIsolation {
		owner,
		handle: handle as usize,
		journal_path,
		_lock_file: lock_file,
		journal,
	});
	Ok(VirtualDisplayStatus {
		active:           true,
		display_id:       Some(display_id),
		isolated_windows: 0,
		journal_id:       Some(id),
		cleanup_failed:   false,
	})
}

/// Record a window's original geometry in the write-ahead journal (`fsync`ed)
/// before moving it onto the virtual display.
pub fn record_before_move(entry: IsolatedWindowEntry) -> Result<(), (&'static str, String)> {
	let mut guard = ACTIVE.lock();
	let Some(active) = guard.as_mut() else {
		return Err((
			"COMPUTER_MODE_RESTRICTED",
			"no active virtual display isolation session".to_string(),
		));
	};
	if !active
		.journal
		.entries
		.iter()
		.any(|e| e.window_id == entry.window_id && e.pid == entry.pid)
	{
		active.journal.entries.push(entry);
	}
	sync_journal_file(&active.journal_path, &active.journal)
		.map_err(|err| ("COMPUTER_VIRTUAL_DISPLAY_FAILED", err))
}

/// Restore every journaled window using `restore_fn` and then destroy the
/// virtual display. Journal is removed only when `report.failed == 0`.
pub fn stop_with_restorer<F>(owner: Option<&str>, mut restore_fn: F) -> RestoreReport
where
	F: FnMut(&IsolatedWindowEntry) -> Result<bool, String>,
{
	let mut guard = ACTIVE.lock();
	let Some(active) = guard.as_ref() else {
		return RestoreReport::default();
	};
	if let Some(req_owner) = owner
		&& active.owner != req_owner
	{
		return RestoreReport::default();
	}
	let Some(active) = guard.take() else {
		return RestoreReport::default();
	};
	drop(guard);

	let report = restore_entries(&active.journal.entries, &mut restore_fn);
	// SAFETY: handle was allocated by `skc_vdisplay_create` and taken exclusively.
	unsafe { skc_vdisplay_destroy(active.handle as *mut c_void) };

	if report.failed == 0 {
		let _ = fs::remove_file(&active.journal_path);
		*CLEANUP_FAILED.lock() = false;
	} else {
		*CLEANUP_FAILED.lock() = true;
	}
	report
}

/// Scan `dir` for orphaned journals whose owner process died (`flock`
/// succeeds), run `restore_fn` for each entry, and delete recovered journals.
pub fn recover_orphaned_journals<F>(dir: &Path, mut restore_fn: F) -> RestoreReport
where
	F: FnMut(&IsolatedWindowEntry) -> Result<bool, String>,
{
	let mut total = RestoreReport::default();
	let Ok(entries) = fs::read_dir(dir) else {
		return total;
	};
	for entry in entries.flatten() {
		let path = entry.path();
		if path.extension().and_then(|e| e.to_str()) != Some("json") {
			continue;
		}
		let Ok(file) = OpenOptions::new().read(true).write(true).open(&path) else {
			continue;
		};
		// SAFETY: valid file descriptor; non-blocking exclusive flock tests liveness.
		let locked = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0;
		if !locked {
			continue;
		}
		let Ok(raw) = fs::read_to_string(&path) else {
			continue;
		};
		let Ok(journal) = serde_json::from_str::<IsolationJournal>(&raw) else {
			continue;
		};
		let report = restore_entries(&journal.entries, &mut restore_fn);
		total.restored += report.restored;
		total.missing += report.missing;
		total.failed += report.failed;
		if report.failed == 0 {
			let _ = fs::remove_file(&path);
		} else {
			*CLEANUP_FAILED.lock() = true;
		}
	}
	total
}

/// Restore a single journaled window back to its recorded original frame via
/// macOS Accessibility (`AXPosition` + `AXSize`).
pub fn restore_window_frame(entry: &IsolatedWindowEntry) -> Result<bool, String> {
	crate::computer::ax::set_window_frame(
		entry.pid,
		entry.window_id,
		entry.orig_x,
		entry.orig_y,
		entry.orig_width,
		entry.orig_height,
	)
}

/// Teardown called by K1 kill-switch cleanup worker (JS-independent).
pub fn teardown_on_kill_switch() -> RestoreReport {
	stop_with_restorer(None, restore_window_frame)
}

fn restore_entries<F>(entries: &[IsolatedWindowEntry], restore_fn: &mut F) -> RestoreReport
where
	F: FnMut(&IsolatedWindowEntry) -> Result<bool, String>,
{
	let mut report = RestoreReport::default();
	for entry in entries {
		match restore_fn(entry) {
			Ok(true) => report.restored += 1,
			Ok(false) => report.missing += 1,
			Err(_) => report.failed += 1,
		}
	}
	report
}

fn write_and_lock_journal(path: &Path, journal: &IsolationJournal) -> Result<File, String> {
	let mut file = OpenOptions::new()
		.create(true)
		.read(true)
		.write(true)
		.truncate(true)
		.open(path)
		.map_err(|err| format!("open journal failed: {err}"))?;
	// SAFETY: valid open fd.
	if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
		return Err("failed to acquire flock on isolation journal".to_string());
	}
	let json =
		serde_json::to_vec_pretty(journal).map_err(|err| format!("serialize journal: {err}"))?;
	file
		.write_all(&json)
		.map_err(|err| format!("write journal: {err}"))?;
	file
		.sync_all()
		.map_err(|err| format!("fsync journal: {err}"))?;
	Ok(file)
}

fn sync_journal_file(path: &Path, journal: &IsolationJournal) -> Result<(), String> {
	let json =
		serde_json::to_vec_pretty(journal).map_err(|err| format!("serialize journal: {err}"))?;
	let mut file = OpenOptions::new()
		.write(true)
		.truncate(true)
		.open(path)
		.map_err(|err| format!("open journal for sync: {err}"))?;
	file
		.write_all(&json)
		.map_err(|err| format!("write journal: {err}"))?;
	file
		.sync_all()
		.map_err(|err| format!("fsync journal: {err}"))?;
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn recover_orphaned_journals_restores_and_removes_on_success_only() {
		let dir = std::env::temp_dir().join(format!("skc-iso-test-{}", std::process::id()));
		let _ = fs::remove_dir_all(&dir);
		fs::create_dir_all(&dir).unwrap();

		let entry = IsolatedWindowEntry {
			pid:             1234,
			app_id:          "com.example.fixture".into(),
			window_id:       77,
			orig_x:          100.0,
			orig_y:          120.0,
			orig_width:      400.0,
			orig_height:     300.0,
			orig_display_id: 1,
		};
		let journal = IsolationJournal {
			id:                 "orphan-1".into(),
			virtual_display_id: 99,
			entries:            vec![entry.clone()],
		};
		let path = dir.join("orphan-1.json");
		fs::write(&path, serde_json::to_vec(&journal).unwrap()).unwrap();

		// When restore fails, journal MUST remain on disk (never hide restoration
		// failure).
		let failed = recover_orphaned_journals(&dir, |_| Err("ax failed".into()));
		assert_eq!(failed, RestoreReport { restored: 0, missing: 0, failed: 1 });
		assert!(path.exists(), "journal must stay when restoration fails");

		// When restore succeeds, journal is removed.
		let ok = recover_orphaned_journals(&dir, |e| {
			assert_eq!(e.window_id, 77);
			Ok(true)
		});
		assert_eq!(ok, RestoreReport { restored: 1, missing: 0, failed: 0 });
		assert!(!path.exists(), "journal must be removed after successful restore");

		let _ = fs::remove_dir_all(&dir);
	}
}
