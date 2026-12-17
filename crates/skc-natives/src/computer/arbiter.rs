//! Pure input-arbitration state machine for computer-use kill-switch and
//! human takeover detection.
//!
//! Independently implemented in Rust for SKC; interaction rules (event-source
//! tag filtering, Esc-twice kill-switch, Drive-mode user takeover with pointer
//! tolerance, unchanged-modifier filtering) are inspired by Freefall's safety
//! model.
//!
//! No OS APIs are called here so every rule is unit-tested deterministically.

use std::collections::VecDeque;

use super::supervisor::PointerTolerance;

/// Distinct tag stored in `kCGEventSourceUserData` on synthetic events posted
/// by SKC's `MacEventSink` (`"SKCCOMP1"` in ASCII) so the global event tap
/// ignores our own injected input.
pub const SKC_EVENT_USER_DATA: i64 = 0x534b_4343_4f4d_5031;

/// Maximum interval between two Esc key-down events that triggers the global
/// double-escape kill-switch (ms).
pub const DOUBLE_ESCAPE_WINDOW_MS: u64 = 1_000;

/// macOS virtual keycode for Escape.
pub const ESCAPE_KEYCODE: i64 = 53;

/// Default kill-switch hotkey modifiers: Control + Option + Command.
pub const FLAG_CONTROL: u64 = 0x0004_0000;
pub const FLAG_OPTION: u64 = 0x0008_0000;
pub const FLAG_COMMAND: u64 = 0x0010_0000;
pub const HOTKEY_MODS: u64 = FLAG_CONTROL | FLAG_OPTION | FLAG_COMMAND;

/// Device-independent modifier bits (`CapsLock`, Shift, Control, Option,
/// Command, Fn).
///
/// Ignoring side-specific/coalescing bits prevents keyboard remappers from
/// generating spurious takeover interrupts on app switches.
pub const DEVICE_INDEPENDENT_MODIFIER_MASK: u64 =
	0x0001_0000 | 0x0002_0000 | 0x0004_0000 | 0x0008_0000 | 0x0010_0000 | 0x0080_0000;

/// Kind of observed OS input event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservedInputKind {
	KeyDown,
	FlagsChanged,
	MouseDown,
	MouseMove,
	MouseDrag,
	Scroll,
}

/// Reduced OS event fed into [`InputArbiter`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ObservedInput {
	pub kind:      ObservedInputKind,
	pub keycode:   Option<i64>,
	pub flags:     u64,
	pub user_data: i64,
	pub time_ms:   u64,
	pub x:         Option<f64>,
	pub y:         Option<f64>,
}

impl ObservedInput {
	/// Whether this event was posted by SKC itself.
	#[must_use]
	pub const fn is_skc_synthetic(&self) -> bool {
		self.user_data == SKC_EVENT_USER_DATA
	}
}

/// Outcome of observing one input event.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArbiterDecision {
	/// Event requires no supervisor action.
	Ignore,
	/// Global kill-switch chord (`Control+Option+Command+Escape`) matched.
	KillHotkey,
	/// Human pressed Escape twice within [`DOUBLE_ESCAPE_WINDOW_MS`].
	KillDoubleEscape,
	/// Human took control during an active Drive-mode action.
	UserTakeover,
}

/// Whether `keycode` + `flags` matches the legacy global kill-switch combo.
#[must_use]
pub const fn matches_hotkey(keycode: i64, flags: u64) -> bool {
	keycode == ESCAPE_KEYCODE && (flags & HOTKEY_MODS) == HOTKEY_MODS
}

#[derive(Debug, Clone, Copy)]
struct MotionSample {
	time_ms: u64,
	x:       Option<f64>,
	y:       Option<f64>,
}

/// Stateful arbiter tracking double-escape timing, modifier transitions, and
/// pointer-motion takeover hysteresis.
pub struct InputArbiter {
	last_escape_ms: Option<u64>,
	last_modifiers: u64,
	moves:          VecDeque<MotionSample>,
}

impl InputArbiter {
	#[must_use]
	pub const fn new() -> Self {
		Self { last_escape_ms: None, last_modifiers: 0, moves: VecDeque::new() }
	}

	/// Clear transient double-escape timing and pointer-motion samples on
	/// user-only supervisor reset while preserving modifier baselines.
	pub fn reset(&mut self) {
		self.last_escape_ms = None;
		self.moves.clear();
	}

	/// Process one OS input event and decide whether the supervisor should latch
	/// a kill-switch or interrupt Drive mode.
	pub fn observe(
		&mut self,
		input: ObservedInput,
		drive_busy: bool,
		tolerance: PointerTolerance,
	) -> ArbiterDecision {
		if input.is_skc_synthetic() {
			return ArbiterDecision::Ignore;
		}

		// Check legacy hotkey first (works in all modes, even if posted in tests).
		if input.kind == ObservedInputKind::KeyDown
			&& let Some(keycode) = input.keycode
			&& matches_hotkey(keycode, input.flags)
		{
			self.last_escape_ms = None;
			return ArbiterDecision::KillHotkey;
		}

		// Ignore no-op flagsChanged events where device-independent modifiers did not
		// change.
		if input.kind == ObservedInputKind::FlagsChanged {
			let mods = input.flags & DEVICE_INDEPENDENT_MODIFIER_MASK;
			let unchanged = mods == self.last_modifiers;
			self.last_modifiers = mods;
			if unchanged {
				return ArbiterDecision::Ignore;
			}
			return if drive_busy {
				ArbiterDecision::UserTakeover
			} else {
				ArbiterDecision::Ignore
			};
		}

		// Plain Escape: twice within DOUBLE_ESCAPE_WINDOW_MS triggers global
		// kill-switch in every mode (Drive and Background). A single Escape
		// interrupts Drive mode.
		if input.kind == ObservedInputKind::KeyDown && input.keycode == Some(ESCAPE_KEYCODE) {
			if let Some(prev) = self.last_escape_ms
				&& input.time_ms >= prev
				&& input.time_ms - prev <= DOUBLE_ESCAPE_WINDOW_MS
			{
				self.last_escape_ms = None;
				return ArbiterDecision::KillDoubleEscape;
			}
			self.last_escape_ms = Some(input.time_ms);
			return if drive_busy {
				ArbiterDecision::UserTakeover
			} else {
				ArbiterDecision::Ignore
			};
		}

		if !drive_busy {
			self.moves.clear();
			return ArbiterDecision::Ignore;
		}

		match input.kind {
			ObservedInputKind::KeyDown
			| ObservedInputKind::MouseDown
			| ObservedInputKind::MouseDrag
			| ObservedInputKind::Scroll
			| ObservedInputKind::FlagsChanged => ArbiterDecision::UserTakeover,
			ObservedInputKind::MouseMove => self.observe_motion(input, tolerance),
		}
	}

	fn observe_motion(
		&mut self,
		input: ObservedInput,
		tolerance: PointerTolerance,
	) -> ArbiterDecision {
		let (threshold, window_ms, min_travel): (usize, u64, f64) = match tolerance {
			PointerTolerance::Off => return ArbiterDecision::Ignore,
			PointerTolerance::Sensitive => (2, 250, 0.0),
			PointerTolerance::Standard => (3, 250, 0.0),
			PointerTolerance::Assistive => (3, 500, 48.0),
		};

		while let Some(front) = self.moves.front() {
			if input.time_ms.saturating_sub(front.time_ms) > window_ms {
				self.moves.pop_front();
			} else {
				break;
			}
		}
		self.moves.push_back(MotionSample {
			time_ms: input.time_ms,
			x:       input.x,
			y:       input.y,
		});

		if self.moves.len() < threshold {
			return ArbiterDecision::Ignore;
		}

		if min_travel > 0.0
			&& let (Some(first), Some(bx), Some(by)) = (self.moves.front(), input.x, input.y)
			&& let (Some(ax), Some(ay)) = (first.x, first.y)
		{
			let dist = (bx - ax).hypot(by - ay);
			if dist < min_travel {
				return ArbiterDecision::Ignore;
			}
		}

		self.moves.clear();
		ArbiterDecision::UserTakeover
	}
}

impl Default for InputArbiter {
	fn default() -> Self {
		Self::new()
	}
}

#[cfg(test)]
mod tests {
	use super::{
		ArbiterDecision, DOUBLE_ESCAPE_WINDOW_MS, ESCAPE_KEYCODE, FLAG_COMMAND, HOTKEY_MODS,
		InputArbiter, ObservedInput, ObservedInputKind, SKC_EVENT_USER_DATA, matches_hotkey,
	};
	use crate::computer::supervisor::PointerTolerance;

	fn key_down(keycode: i64, flags: u64, time_ms: u64) -> ObservedInput {
		ObservedInput {
			kind: ObservedInputKind::KeyDown,
			keycode: Some(keycode),
			flags,
			user_data: 0,
			time_ms,
			x: None,
			y: None,
		}
	}

	fn mouse_move(x: f64, y: f64, time_ms: u64) -> ObservedInput {
		ObservedInput {
			kind: ObservedInputKind::MouseMove,
			keycode: None,
			flags: 0,
			user_data: 0,
			time_ms,
			x: Some(x),
			y: Some(y),
		}
	}

	#[test]
	fn ignores_skc_synthetic_events() {
		let mut arbiter = InputArbiter::new();
		let mut ev = key_down(ESCAPE_KEYCODE, HOTKEY_MODS, 100);
		ev.user_data = SKC_EVENT_USER_DATA;
		assert_eq!(arbiter.observe(ev, true, PointerTolerance::Standard), ArbiterDecision::Ignore);
	}

	#[test]
	fn matches_legacy_hotkey_in_any_mode() {
		assert!(matches_hotkey(ESCAPE_KEYCODE, HOTKEY_MODS));
		let mut arbiter = InputArbiter::new();
		assert_eq!(
			arbiter.observe(
				key_down(ESCAPE_KEYCODE, HOTKEY_MODS, 100),
				false,
				PointerTolerance::Standard
			),
			ArbiterDecision::KillHotkey
		);
	}

	#[test]
	fn double_escape_within_window_triggers_kill_even_when_idle() {
		let mut arbiter = InputArbiter::new();
		assert_eq!(
			arbiter.observe(key_down(ESCAPE_KEYCODE, 0, 1_000), false, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(
				key_down(ESCAPE_KEYCODE, 0, 1_000 + DOUBLE_ESCAPE_WINDOW_MS),
				false,
				PointerTolerance::Standard
			),
			ArbiterDecision::KillDoubleEscape
		);
		// Third escape starts a fresh window rather than chaining immediately.
		assert_eq!(
			arbiter.observe(key_down(ESCAPE_KEYCODE, 0, 2_100), false, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
	}

	#[test]
	fn double_escape_outside_window_does_not_kill() {
		let mut arbiter = InputArbiter::new();
		assert_eq!(
			arbiter.observe(key_down(ESCAPE_KEYCODE, 0, 1_000), false, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(
				key_down(ESCAPE_KEYCODE, 0, 1_000 + DOUBLE_ESCAPE_WINDOW_MS + 1),
				false,
				PointerTolerance::Standard
			),
			ArbiterDecision::Ignore
		);
	}

	#[test]
	fn human_input_interrupts_only_during_drive_mode() {
		let mut arbiter = InputArbiter::new();
		// Idle / background mode: clicks and typing do not interrupt.
		assert_eq!(
			arbiter.observe(key_down(12, 0, 100), false, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		// Drive mode: key down interrupts immediately.
		assert_eq!(
			arbiter.observe(key_down(12, 0, 200), true, PointerTolerance::Standard),
			ArbiterDecision::UserTakeover
		);
	}

	#[test]
	fn unchanged_flags_changed_does_not_interrupt() {
		let mut arbiter = InputArbiter::new();
		let unchanged = ObservedInput {
			kind:      ObservedInputKind::FlagsChanged,
			keycode:   None,
			flags:     0,
			user_data: 0,
			time_ms:   100,
			x:         None,
			y:         None,
		};
		assert_eq!(
			arbiter.observe(unchanged, true, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		let pressed_cmd = ObservedInput { flags: FLAG_COMMAND, time_ms: 120, ..unchanged };
		assert_eq!(
			arbiter.observe(pressed_cmd, true, PointerTolerance::Standard),
			ArbiterDecision::UserTakeover
		);
	}

	#[test]
	fn pointer_tolerance_gates_mouse_motion_takeover() {
		let mut arbiter = InputArbiter::new();
		// Standard requires 3 moves within 250 ms.
		assert_eq!(
			arbiter.observe(mouse_move(10.0, 10.0, 100), true, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(mouse_move(12.0, 10.0, 150), true, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(mouse_move(14.0, 10.0, 200), true, PointerTolerance::Standard),
			ArbiterDecision::UserTakeover
		);

		// Assistive ignores small jitter (< 48pt) even with 3 events.
		assert_eq!(
			arbiter.observe(mouse_move(100.0, 100.0, 1_000), true, PointerTolerance::Assistive),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(mouse_move(105.0, 105.0, 1_100), true, PointerTolerance::Assistive),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(mouse_move(110.0, 110.0, 1_200), true, PointerTolerance::Assistive),
			ArbiterDecision::Ignore
		);
		// Deliberate 60pt move interrupts in Assistive mode.
		assert_eq!(
			arbiter.observe(mouse_move(170.0, 100.0, 1_300), true, PointerTolerance::Assistive),
			ArbiterDecision::UserTakeover
		);

		// Off never interrupts on motion.
		for i in 0u32..5 {
			assert_eq!(
				arbiter.observe(
					mouse_move(f64::from(i) * 50.0, 0.0, 2_000 + u64::from(i) * 20),
					true,
					PointerTolerance::Off
				),
				ArbiterDecision::Ignore
			);
		}
	}

	#[test]
	fn reset_clears_pending_escape_and_motion_samples() {
		let mut arbiter = InputArbiter::new();
		// Prime first Esc and two motion samples.
		assert_eq!(
			arbiter.observe(key_down(ESCAPE_KEYCODE, 0, 1_000), false, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(mouse_move(1.0, 1.0, 1_050), true, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		assert_eq!(
			arbiter.observe(mouse_move(2.0, 1.0, 1_100), true, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);

		arbiter.reset();

		// A single Esc within the old window no longer triggers double-Esc.
		assert_eq!(
			arbiter.observe(key_down(ESCAPE_KEYCODE, 0, 1_200), false, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
		// A single motion sample no longer completes the old 3-event burst.
		assert_eq!(
			arbiter.observe(mouse_move(3.0, 1.0, 1_210), true, PointerTolerance::Standard),
			ArbiterDecision::Ignore
		);
	}
}
