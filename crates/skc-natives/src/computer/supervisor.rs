//! Process-global kill-switch supervisor for computer-use.
//!
//! # Role
//! The supervisor is the safety authority for autonomous input: side-effecting
//! actions may fire only while [`Supervisor::input_allowed`] holds, and a stop
//! (global hotkey or TUI key) latches [`Supervisor::is_suspended`] until a
//! **user-only** [`Supervisor::reset`]. The model-facing surface can never
//! reset suspension.
//!
//! `input_allowed` is fail-closed: it requires the stop path to be live
//! (`hotkey_live`), a fresh heartbeat from that stop path, and a non-suspended
//! state. If the hotkey listener dies (heartbeat goes stale or liveness drops),
//! input is disabled automatically.
//!
//! This module is pure state (atomics + timestamps) so the safety logic is
//! unit-tested deterministically without OS event taps; the OS hotkey listener
//! (a `CFRunLoop` `CGEventTap`) drives
//! `set_hotkey_live`/`heartbeat`/`trigger_stop` and is verified separately.

use std::{
	sync::{
		OnceLock,
		atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering},
	},
	time::{SystemTime, UNIX_EPOCH},
};

/// Max age of the stop-path heartbeat before input is disabled (ms).
pub const HEARTBEAT_FRESH_MS: u64 = 2_000;

/// Why the supervisor stopped or interrupted computer-use input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum StopReason {
	/// No stop or takeover is active.
	None         = 0,
	/// Global kill-switch hotkey combo latched suspension.
	Hotkey       = 1,
	/// Esc pressed twice within the kill-switch window latched suspension.
	DoubleEscape = 2,
	/// Human mouse/keyboard input interrupted an active Drive-mode action.
	UserTakeover = 3,
}

impl StopReason {
	#[must_use]
	pub const fn from_u8(value: u8) -> Self {
		match value {
			1 => Self::Hotkey,
			2 => Self::DoubleEscape,
			3 => Self::UserTakeover,
			_ => Self::None,
		}
	}

	/// Stable wire string for TS/status reporting.
	#[must_use]
	pub const fn as_str(self) -> &'static str {
		match self {
			Self::None => "none",
			Self::Hotkey => "hotkey",
			Self::DoubleEscape => "double_escape",
			Self::UserTakeover => "user_takeover",
		}
	}
}

/// How much human pointer movement counts as taking over from Drive mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum PointerTolerance {
	/// 3 motion events within 250 ms.
	Standard  = 0,
	/// 2 motion events within 250 ms.
	Sensitive = 1,
	/// 3 motion events within 500 ms travelling at least 48 logical points.
	Assistive = 2,
	/// Pointer motion alone does not trigger takeover (clicks/keys/Esc still
	/// do).
	Off       = 3,
}

impl PointerTolerance {
	#[must_use]
	pub const fn from_u8(value: u8) -> Self {
		match value {
			1 => Self::Sensitive,
			2 => Self::Assistive,
			3 => Self::Off,
			_ => Self::Standard,
		}
	}

	/// Parse a settings/wire string into a [`PointerTolerance`].
	#[must_use]
	pub fn parse(value: &str) -> Option<Self> {
		match value.trim().to_ascii_lowercase().as_str() {
			"standard" => Some(Self::Standard),
			"sensitive" => Some(Self::Sensitive),
			"assistive" => Some(Self::Assistive),
			"off" => Some(Self::Off),
			_ => None,
		}
	}

	#[must_use]
	pub const fn as_str(self) -> &'static str {
		match self {
			Self::Standard => "standard",
			Self::Sensitive => "sensitive",
			Self::Assistive => "assistive",
			Self::Off => "off",
		}
	}
}

/// RAII guard that marks a Drive-mode action in flight while held.
pub struct DriveActionGuard<'a> {
	supervisor: &'a Supervisor,
}

impl Drop for DriveActionGuard<'_> {
	fn drop(&mut self) {
		self
			.supervisor
			.drive_busy_depth
			.fetch_sub(1, Ordering::SeqCst);
	}
}

/// Snapshot of supervisor state used for gating and status reporting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SupervisorStatus {
	/// Input is latched off until a user-only reset.
	pub suspended:       bool,
	/// The global stop path (hotkey/event-tap) reports itself live.
	pub hotkey_live:     bool,
	/// The stop path's heartbeat is within [`HEARTBEAT_FRESH_MS`].
	pub heartbeat_fresh: bool,
	/// Human input interrupted an in-flight Drive-mode action.
	pub user_takeover:   bool,
	/// Most severe active stop/interruption reason.
	pub stop_reason:     StopReason,
}

impl SupervisorStatus {
	/// Whether side-effecting input may fire: live, fresh, and not suspended.
	#[must_use]
	pub const fn input_allowed(self) -> bool {
		self.hotkey_live && self.heartbeat_fresh && !self.suspended
	}
}

/// Process-global kill-switch state.
pub struct Supervisor {
	suspended:         AtomicBool,
	user_takeover:     AtomicBool,
	stop_reason:       AtomicU8,
	drive_busy_depth:  AtomicUsize,
	pointer_tolerance: AtomicU8,
	hotkey_live:       AtomicBool,
	last_heartbeat_ms: AtomicU64,
}

fn now_ms() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

impl Supervisor {
	/// Construct a fresh supervisor: not suspended, stop path not yet live.
	#[must_use]
	pub const fn new() -> Self {
		Self {
			suspended:         AtomicBool::new(false),
			user_takeover:     AtomicBool::new(false),
			stop_reason:       AtomicU8::new(StopReason::None as u8),
			drive_busy_depth:  AtomicUsize::new(0),
			pointer_tolerance: AtomicU8::new(PointerTolerance::Standard as u8),
			hotkey_live:       AtomicBool::new(false),
			last_heartbeat_ms: AtomicU64::new(0),
		}
	}

	/// The process-global supervisor singleton.
	pub fn global() -> &'static Self {
		static GLOBAL: OnceLock<Supervisor> = OnceLock::new();
		GLOBAL.get_or_init(Self::new)
	}

	/// Record that the stop path is live (or not) and refresh its heartbeat.
	pub fn set_hotkey_live(&self, live: bool) {
		self.hotkey_live.store(live, Ordering::SeqCst);
		if live {
			self.last_heartbeat_ms.store(now_ms(), Ordering::SeqCst);
		}
	}

	/// Heartbeat from the live stop path (call on a fixed interval).
	pub fn heartbeat(&self) {
		self.heartbeat_at(now_ms());
	}

	/// Heartbeat with an explicit timestamp (deterministic in tests).
	pub fn heartbeat_at(&self, at_ms: u64) {
		self.last_heartbeat_ms.store(at_ms, Ordering::SeqCst);
	}

	/// Latch suspension: abort further input until a user-only [`reset`].
	/// Invoked by the global hotkey or TUI stop key.
	///
	/// [`reset`]: Supervisor::reset
	pub fn trigger_stop(&self) {
		self
			.stop_reason
			.store(StopReason::Hotkey as u8, Ordering::SeqCst);
		self.suspended.store(true, Ordering::SeqCst);
	}

	/// Latch suspension from pressing Esc twice within the stop window.
	pub fn trigger_double_escape(&self) {
		self
			.stop_reason
			.store(StopReason::DoubleEscape as u8, Ordering::SeqCst);
		self.suspended.store(true, Ordering::SeqCst);
	}

	/// Mark that the user took over the mouse or keyboard during Drive mode.
	///
	/// Unlike [`trigger_stop`], takeover interrupts the current Drive action
	/// without latching permanent suspension; background AX actions never mark
	/// `drive_busy`, so user input in other apps does not interrupt them.
	pub fn trigger_user_takeover(&self) {
		self.user_takeover.store(true, Ordering::SeqCst);
		let _ = self.stop_reason.compare_exchange(
			StopReason::None as u8,
			StopReason::UserTakeover as u8,
			Ordering::SeqCst,
			Ordering::SeqCst,
		);
	}

	/// Clear a transient user-takeover flag at the start of a new
	/// user-authorized turn. Never clears [`is_suspended`].
	pub fn clear_user_takeover(&self) {
		self.user_takeover.store(false, Ordering::SeqCst);
		let _ = self.stop_reason.compare_exchange(
			StopReason::UserTakeover as u8,
			StopReason::None as u8,
			Ordering::SeqCst,
			Ordering::SeqCst,
		);
	}

	/// Clear suspension. **User-only** — never wire this to the model-facing
	/// tool schema or generic tool dispatch.
	pub fn reset(&self) {
		self.suspended.store(false, Ordering::SeqCst);
		self.user_takeover.store(false, Ordering::SeqCst);
		self
			.stop_reason
			.store(StopReason::None as u8, Ordering::SeqCst);
	}

	/// Whether input is currently latched off.
	#[must_use]
	pub fn is_suspended(&self) -> bool {
		self.suspended.load(Ordering::SeqCst)
	}

	/// Whether human input interrupted an active Drive-mode action.
	#[must_use]
	pub fn is_user_takeover(&self) -> bool {
		self.user_takeover.load(Ordering::SeqCst)
	}

	/// Enter an active Drive-mode action scope; human input observed while this
	/// guard is live triggers [`trigger_user_takeover`].
	pub fn begin_drive_action(&self) -> DriveActionGuard<'_> {
		self.drive_busy_depth.fetch_add(1, Ordering::SeqCst);
		DriveActionGuard { supervisor: self }
	}

	/// Whether any Drive-mode input action is currently executing.
	#[must_use]
	pub fn is_drive_busy(&self) -> bool {
		self.drive_busy_depth.load(Ordering::SeqCst) > 0
	}

	/// Configure pointer movement tolerance for Drive-mode user takeover.
	pub fn set_pointer_tolerance(&self, tolerance: PointerTolerance) {
		self
			.pointer_tolerance
			.store(tolerance as u8, Ordering::SeqCst);
	}

	/// Current pointer movement tolerance.
	#[must_use]
	pub fn pointer_tolerance(&self) -> PointerTolerance {
		PointerTolerance::from_u8(self.pointer_tolerance.load(Ordering::SeqCst))
	}

	/// Current stop/interruption reason.
	#[must_use]
	pub fn stop_reason(&self) -> StopReason {
		StopReason::from_u8(self.stop_reason.load(Ordering::SeqCst))
	}

	/// Status as of `now_ms` (explicit for tests).
	#[must_use]
	pub fn status_at(&self, now_ms: u64) -> SupervisorStatus {
		let last = self.last_heartbeat_ms.load(Ordering::SeqCst);
		SupervisorStatus {
			suspended:       self.suspended.load(Ordering::SeqCst),
			hotkey_live:     self.hotkey_live.load(Ordering::SeqCst),
			heartbeat_fresh: now_ms.saturating_sub(last) <= HEARTBEAT_FRESH_MS,
			user_takeover:   self.user_takeover.load(Ordering::SeqCst),
			stop_reason:     self.stop_reason(),
		}
	}

	/// Status as of now.
	#[must_use]
	pub fn status(&self) -> SupervisorStatus {
		self.status_at(now_ms())
	}

	/// Whether side-effecting input may fire right now.
	#[must_use]
	pub fn input_allowed(&self) -> bool {
		self.status().input_allowed()
	}
}

impl Default for Supervisor {
	fn default() -> Self {
		Self::new()
	}
}

#[cfg(test)]
mod tests {
	use super::{HEARTBEAT_FRESH_MS, Supervisor};

	#[test]
	fn fresh_supervisor_disallows_input_until_stop_path_is_live() {
		let s = Supervisor::new();
		assert!(!s.status_at(1_000).input_allowed(), "not live yet");
		assert!(!s.is_suspended());
	}

	#[test]
	fn live_and_fresh_allows_input() {
		let s = Supervisor::new();
		s.set_hotkey_live(true);
		s.heartbeat_at(10_000);
		assert!(s.status_at(10_500).input_allowed());
	}

	#[test]
	fn stale_heartbeat_disables_input() {
		let s = Supervisor::new();
		s.set_hotkey_live(true);
		s.heartbeat_at(10_000);
		let stale = 10_000 + HEARTBEAT_FRESH_MS + 1;
		assert!(!s.status_at(stale).input_allowed(), "stale heartbeat must fail closed");
	}

	#[test]
	fn trigger_stop_latches_until_user_reset() {
		let s = Supervisor::new();
		s.set_hotkey_live(true);
		s.heartbeat_at(10_000);
		assert!(s.status_at(10_100).input_allowed());

		s.trigger_stop();
		assert!(s.is_suspended());
		// Even with a live, fresh stop path, suspension keeps input off.
		s.heartbeat_at(10_200);
		assert!(!s.status_at(10_250).input_allowed());

		s.reset();
		assert!(!s.is_suspended());
		s.heartbeat_at(10_300);
		assert!(s.status_at(10_350).input_allowed());
	}

	#[test]
	fn losing_hotkey_liveness_disables_input() {
		let s = Supervisor::new();
		s.set_hotkey_live(true);
		s.heartbeat_at(10_000);
		assert!(s.status_at(10_100).input_allowed());
		s.set_hotkey_live(false);
		assert!(!s.status_at(10_150).input_allowed(), "dead stop path must fail closed");
	}

	#[test]
	fn double_escape_latches_suspension_with_reason() {
		let s = Supervisor::new();
		s.set_hotkey_live(true);
		s.heartbeat_at(10_000);
		s.trigger_double_escape();
		assert!(s.is_suspended());
		assert_eq!(s.stop_reason(), super::StopReason::DoubleEscape);
		// clear_user_takeover must never clear suspension.
		s.clear_user_takeover();
		assert!(s.is_suspended());
		assert_eq!(s.stop_reason(), super::StopReason::DoubleEscape);
	}

	#[test]
	fn user_takeover_and_drive_guard_track_state_cleanly() {
		let s = Supervisor::new();
		assert!(!s.is_drive_busy());
		{
			let _guard = s.begin_drive_action();
			assert!(s.is_drive_busy());
			s.trigger_user_takeover();
			assert!(s.is_user_takeover());
			assert!(!s.is_suspended());
			assert_eq!(s.stop_reason(), super::StopReason::UserTakeover);
		}
		assert!(!s.is_drive_busy());
		s.clear_user_takeover();
		assert!(!s.is_user_takeover());
		assert_eq!(s.stop_reason(), super::StopReason::None);
	}
}
