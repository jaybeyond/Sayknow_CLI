//! macOS native input injection for computer-use.
//!
//! # Safety model
//! Input is **runtime-gated**: [`InputController::guarded`] refuses to
//! construct unless Accessibility is granted (see [`super::permissions`]), so
//! no event can be posted while the TCC gate is closed. This module is also
//! **not** wired to napi or the model surface yet — per the approved plan,
//! input is exposed only after the kill-switch supervisor is proven live.
//!
//! # Testability
//! All event *orchestration* (action → low-level event sequence, held
//! button/modifier tracking, coordinate transforms, release-all cleanup) lives
//! in [`InputController`] over an [`EventSink`] trait. Unit tests drive a
//! [`RecordingSink`] to assert exact sequences without posting real OS events.
//! Only [`MacEventSink`] performs `CGEvent` FFI; its live behavior is verified
//! in a granted `skc` session, not from a non-TCC-trusted test binary.

use super::coords::{CoordError, LogicalPoint, NormalizedDisplay};

/// A mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
	/// Primary (left) button.
	Left,
	/// Secondary (right) button.
	Right,
	/// Tertiary (middle) button.
	Center,
}

/// One low-level event recorded by [`RecordingSink`] for tests.
#[derive(Debug, Clone, PartialEq)]
pub enum SinkOp {
	/// Move the cursor to a logical point.
	Move(LogicalPoint),
	/// Press or release `button` at a logical point.
	Button { at: LogicalPoint, button: MouseButton, down: bool },
	/// Scroll by logical deltas (`dx`, `dy`).
	Scroll { dx: f64, dy: f64 },
	/// Type a unicode string.
	TypeUnicode(String),
	/// Press or release a virtual key code.
	Key { code: u16, down: bool },
}

/// Sink for low-level input events. The real implementation posts `CGEvent`s;
/// the test implementation records them.
pub trait EventSink {
	/// Move the cursor.
	fn move_cursor(&mut self, to: LogicalPoint);
	/// Press or release a mouse button at a point.
	fn mouse_button(&mut self, at: LogicalPoint, button: MouseButton, down: bool);
	/// Scroll by logical deltas.
	fn scroll(&mut self, dx: f64, dy: f64);
	/// Type a unicode string.
	fn type_unicode(&mut self, text: &str);
	/// Press or release a virtual key code.
	fn key(&mut self, code: u16, down: bool);
	/// Press or release a virtual key code with explicit macOS `CGEventFlags`.
	/// Defaults to [`Self::key`] when the sink does not inspect modifier flags.
	fn key_with_flags(&mut self, code: u16, down: bool, _flags: u64) {
		self.key(code, down);
	}
}

/// Error from an input action.
#[derive(Debug, Clone, PartialEq)]
pub enum InputError {
	/// A coordinate could not be mapped to a logical point.
	Coord(CoordError),
	/// A key name was not recognized.
	UnknownKey(String),
}

impl From<CoordError> for InputError {
	fn from(value: CoordError) -> Self {
		Self::Coord(value)
	}
}

impl std::fmt::Display for InputError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			Self::Coord(err) => write!(f, "{err}"),
			Self::UnknownKey(key) => write!(f, "unknown key name: {key}"),
		}
	}
}

impl std::error::Error for InputError {}

/// macOS `CGEventFlags` bitmasks for chord modifiers.
pub const MOD_FLAG_SHIFT: u64 = 0x0002_0000;
pub const MOD_FLAG_CONTROL: u64 = 0x0004_0000;
pub const MOD_FLAG_OPTION: u64 = 0x0008_0000;
pub const MOD_FLAG_COMMAND: u64 = 0x0010_0000;
pub const MOD_FLAG_FN: u64 = 0x0080_0000;

/// Maximum UTF-16 code units per `CGEventKeyboardSetUnicodeString` call on
/// macOS (longer buffers are silently truncated by CoreGraphics).
pub const MAX_UNICODE_EVENT_UNITS: usize = 20;

/// Resolve a named key (or single ANSI key character) to a macOS virtual key
/// code (`<Carbon/HIToolbox/Events.h>`). Returns `None` for unrecognized names.
#[must_use]
pub fn key_code_for(name: &str) -> Option<u16> {
	if name == " " {
		return Some(49);
	}
	let code = match name.trim().to_ascii_lowercase().as_str() {
		// Modifiers
		"cmd" | "command" | "meta" | "super" | "win" | "leftcmd" | "leftcommand" | "leftmeta" => 55,
		"rightcmd" | "rightcommand" | "rightmeta" => 54,
		"shift" | "leftshift" => 56,
		"rightshift" => 60,
		"capslock" | "caps_lock" => 57,
		"option" | "opt" | "alt" | "leftoption" | "leftopt" | "leftalt" => 58,
		"rightoption" | "rightopt" | "rightalt" => 61,
		"control" | "ctrl" | "leftcontrol" | "leftctrl" => 59,
		"rightcontrol" | "rightctrl" => 62,
		"fn" | "function" => 63,
		// Special & navigation keys
		"return" | "enter" => 36,
		"tab" => 48,
		"space" => 49,
		"delete" | "backspace" | "del" => 51,
		"escape" | "esc" => 53,
		"home" => 115,
		"pageup" | "page_up" => 116,
		"forwarddelete" | "forward_delete" | "fwddelete" => 117,
		"end" => 119,
		"pagedown" | "page_down" => 121,
		"left" | "arrowleft" | "arrow_left" => 123,
		"right" | "arrowright" | "arrow_right" => 124,
		"down" | "arrowdown" | "arrow_down" => 125,
		"up" | "arrowup" | "arrow_up" => 126,
		// ANSI letters
		"a" => 0,
		"s" => 1,
		"d" => 2,
		"f" => 3,
		"h" => 4,
		"g" => 5,
		"z" => 6,
		"x" => 7,
		"c" => 8,
		"v" => 9,
		"b" => 11,
		"q" => 12,
		"w" => 13,
		"e" => 14,
		"r" => 15,
		"y" => 16,
		"t" => 17,
		"o" => 31,
		"u" => 32,
		"i" => 34,
		"p" => 35,
		"l" => 37,
		"j" => 38,
		"k" => 40,
		"n" => 45,
		"m" => 46,
		// ANSI digits
		"1" => 18,
		"2" => 19,
		"3" => 20,
		"4" => 21,
		"6" => 22,
		"5" => 23,
		"9" => 25,
		"7" => 26,
		"8" => 28,
		"0" => 29,
		// ANSI punctuation
		"=" | "equal" | "equals" | "plus" => 24,
		"-" | "minus" | "hyphen" => 27,
		"]" | "rightbracket" | "bracketright" => 30,
		"[" | "leftbracket" | "bracketleft" => 33,
		"'" | "quote" | "apostrophe" => 39,
		";" | "semicolon" => 41,
		"\\" | "backslash" => 42,
		"," | "comma" => 43,
		"/" | "slash" => 44,
		"." | "period" | "dot" => 47,
		"`" | "grave" | "backquote" | "backtick" | "tilde" => 50,
		// Function keys
		"f1" => 122,
		"f2" => 120,
		"f3" => 99,
		"f4" => 118,
		"f5" => 96,
		"f6" => 97,
		"f7" => 98,
		"f8" => 100,
		"f9" => 101,
		"f10" => 109,
		"f11" => 103,
		"f12" => 111,
		"f13" => 105,
		"f14" => 107,
		"f15" => 113,
		"f16" => 106,
		"f17" => 64,
		"f18" => 79,
		"f19" => 80,
		"f20" => 90,
		_ => return None,
	};
	Some(code)
}

/// Return the macOS `CGEventFlags` bitmask when `code` is a chord modifier
/// key, or `0` for non-modifier keys.
#[must_use]
pub const fn modifier_flag_for(code: u16) -> u64 {
	match code {
		54 | 55 => MOD_FLAG_COMMAND,
		56 | 60 => MOD_FLAG_SHIFT,
		58 | 61 => MOD_FLAG_OPTION,
		59 | 62 => MOD_FLAG_CONTROL,
		63 => MOD_FLAG_FN,
		_ => 0,
	}
}

/// Split `text` into UTF-16 chunks of at most `max_units` code units without
/// splitting a surrogate pair across chunk boundaries.
#[must_use]
pub fn utf16_chunks(text: &str, max_units: usize) -> Vec<Vec<u16>> {
	let cap = max_units.max(2);
	let mut chunks = Vec::new();
	let mut current = Vec::new();
	let mut buf = [0u16; 2];
	for ch in text.chars() {
		let encoded = ch.encode_utf16(&mut buf);
		if !current.is_empty() && current.len() + encoded.len() > cap {
			chunks.push(std::mem::take(&mut current));
		}
		current.extend_from_slice(encoded);
	}
	if !current.is_empty() {
		chunks.push(current);
	}
	chunks
}

/// Orchestrates input actions over an [`EventSink`], tracking held buttons and
/// keys so [`InputController::release_all`] can clean up after an abort or
/// error.
pub struct InputController<S: EventSink> {
	sink:         S,
	cursor:       LogicalPoint,
	held_buttons: Vec<MouseButton>,
	held_keys:    Vec<u16>,
}

impl<S: EventSink> InputController<S> {
	/// Construct a controller over `sink`. Prefer [`InputController::guarded`]
	/// for any path that posts real events.
	pub const fn new(sink: S) -> Self {
		Self {
			sink,
			cursor: LogicalPoint { x: 0.0, y: 0.0 },
			held_buttons: Vec::new(),
			held_keys: Vec::new(),
		}
	}

	/// The most recent cursor position.
	#[must_use]
	pub const fn cursor(&self) -> LogicalPoint {
		self.cursor
	}

	/// Whether any mouse button is currently held.
	#[must_use]
	pub const fn has_held_buttons(&self) -> bool {
		!self.held_buttons.is_empty()
	}

	/// Whether any keyboard key is currently held.
	#[must_use]
	pub const fn has_held_keys(&self) -> bool {
		!self.held_keys.is_empty()
	}

	/// Consume the controller and return the underlying sink (e.g. to inspect
	/// recorded events in tests).
	#[must_use]
	pub fn into_sink(self) -> S {
		self.sink
	}

	fn press(&mut self, at: LogicalPoint, button: MouseButton) {
		self.sink.mouse_button(at, button, true);
		if !self.held_buttons.contains(&button) {
			self.held_buttons.push(button);
		}
	}

	fn release(&mut self, at: LogicalPoint, button: MouseButton) {
		self.sink.mouse_button(at, button, false);
		self.held_buttons.retain(|held| *held != button);
	}

	fn press_key(&mut self, code: u16, flags: u64) {
		self.sink.key_with_flags(code, true, flags);
		if !self.held_keys.contains(&code) {
			self.held_keys.push(code);
		}
	}

	fn release_key(&mut self, code: u16, flags: u64) {
		self.sink.key_with_flags(code, false, flags);
		self.held_keys.retain(|held| *held != code);
	}

	/// Move the cursor to a screenshot-space pixel on `display`.
	///
	/// # Errors
	/// Returns [`InputError::Coord`] when the pixel is out of bounds.
	pub fn move_to(
		&mut self,
		display: &NormalizedDisplay,
		x: f64,
		y: f64,
	) -> Result<(), InputError> {
		let point = display.to_logical_point(x, y)?;
		self.cursor = point;
		self.sink.move_cursor(point);
		Ok(())
	}

	/// Move to `(x, y)` and click `button`.
	///
	/// # Errors
	/// Returns [`InputError::Coord`] when the pixel is out of bounds.
	pub fn click(
		&mut self,
		display: &NormalizedDisplay,
		x: f64,
		y: f64,
		button: MouseButton,
	) -> Result<(), InputError> {
		self.move_to(display, x, y)?;
		let at = self.cursor;
		self.press(at, button);
		self.release(at, button);
		Ok(())
	}

	/// Double-click `button` at `(x, y)`.
	///
	/// # Errors
	/// Returns [`InputError::Coord`] when the pixel is out of bounds.
	pub fn double_click(
		&mut self,
		display: &NormalizedDisplay,
		x: f64,
		y: f64,
		button: MouseButton,
	) -> Result<(), InputError> {
		self.click(display, x, y, button)?;
		let at = self.cursor;
		self.press(at, button);
		self.release(at, button);
		Ok(())
	}

	/// Press at `(from_x, from_y)`, drag to `(to_x, to_y)`, and release.
	/// Releases the button on the error path so no button is left held.
	///
	/// # Errors
	/// Returns [`InputError::Coord`] when either pixel is out of bounds.
	pub fn drag(
		&mut self,
		display: &NormalizedDisplay,
		from_x: f64,
		from_y: f64,
		to_x: f64,
		to_y: f64,
		button: MouseButton,
	) -> Result<(), InputError> {
		self.move_to(display, from_x, from_y)?;
		let start = self.cursor;
		self.press(start, button);
		match display.to_logical_point(to_x, to_y) {
			Ok(end) => {
				self.cursor = end;
				self.sink.move_cursor(end);
				self.release(end, button);
				Ok(())
			},
			Err(err) => {
				// Out-of-bounds destination: release the held button before erroring.
				self.release(start, button);
				Err(InputError::Coord(err))
			},
		}
	}

	/// Scroll by logical deltas after moving to `(x, y)`.
	///
	/// # Errors
	/// Returns [`InputError::Coord`] when the pixel is out of bounds.
	pub fn scroll(
		&mut self,
		display: &NormalizedDisplay,
		x: f64,
		y: f64,
		dx: f64,
		dy: f64,
	) -> Result<(), InputError> {
		self.move_to(display, x, y)?;
		self.sink.scroll(dx, dy);
		Ok(())
	}

	/// Type a unicode string.
	pub fn type_text(&mut self, text: &str) {
		self.sink.type_unicode(text);
	}

	/// Press and release named keys. When `keys` includes modifier keys (such as
	/// `cmd`, `ctrl`, `option`, `shift`, `fn`), modifiers are held with matching
	/// `CGEventFlags` across the non-modifier keys and released in reverse
	/// order. All key names are validated before any event is emitted.
	///
	/// # Errors
	/// Returns [`InputError::UnknownKey`] when any name is unrecognized (zero
	/// events emitted).
	pub fn keypress(&mut self, keys: &[String]) -> Result<(), InputError> {
		let mut modifiers: Vec<(u16, u64)> = Vec::new();
		let mut regulars: Vec<u16> = Vec::new();
		for name in keys {
			let code = key_code_for(name).ok_or_else(|| InputError::UnknownKey(name.clone()))?;
			let flag = modifier_flag_for(code);
			if flag != 0 {
				if !modifiers.iter().any(|(c, _)| *c == code) {
					modifiers.push((code, flag));
				}
			} else {
				regulars.push(code);
			}
		}

		if modifiers.is_empty() {
			for code in regulars {
				self.sink.key_with_flags(code, true, 0);
				self.sink.key_with_flags(code, false, 0);
			}
			return Ok(());
		}

		let mut active_flags = 0u64;
		for &(mod_code, mod_flag) in &modifiers {
			active_flags |= mod_flag;
			self.press_key(mod_code, active_flags);
		}
		for code in regulars {
			self.sink.key_with_flags(code, true, active_flags);
			self.sink.key_with_flags(code, false, active_flags);
		}
		for &(mod_code, mod_flag) in modifiers.iter().rev() {
			active_flags &= !mod_flag;
			self.release_key(mod_code, active_flags);
		}
		Ok(())
	}

	/// Release every held mouse button and keyboard key (idempotent). Run on
	/// abort/error paths so a partial drag or chord never leaves a button or
	/// modifier stuck.
	pub fn release_all(&mut self) {
		let at = self.cursor;
		let held_buttons: Vec<MouseButton> = self.held_buttons.drain(..).collect();
		for button in held_buttons {
			self.sink.mouse_button(at, button, false);
		}
		for code in self.held_keys.drain(..).rev() {
			self.sink.key_with_flags(code, false, 0);
		}
	}
}

#[cfg(target_os = "macos")]
pub use mac::{MacEventSink, current_cursor_position, guarded_controller};

#[cfg(target_os = "macos")]
mod mac {
	//! Real CGEvent-backed [`EventSink`] (macOS). Live behavior is verified in a
	//! granted `skc` session; construction is gated on Accessibility.

	use std::ffi::c_void;

	use super::{EventSink, InputController, MAX_UNICODE_EVENT_UNITS, MouseButton, utf16_chunks};
	use crate::computer::{
		arbiter::SKC_EVENT_USER_DATA,
		coords::LogicalPoint,
		permissions::{PermissionError, require_accessibility_for_input},
	};

	#[repr(C)]
	#[derive(Clone, Copy)]
	struct CgPoint {
		x: f64,
		y: f64,
	}

	type CgEventSourceRef = *mut c_void;
	type CgEventRef = *mut c_void;

	// CGEventType values.
	const LEFT_DOWN: u32 = 1;
	const LEFT_UP: u32 = 2;
	const RIGHT_DOWN: u32 = 3;
	const RIGHT_UP: u32 = 4;
	const MOUSE_MOVED: u32 = 5;
	const OTHER_DOWN: u32 = 25;
	const OTHER_UP: u32 = 26;

	// CGMouseButton values.
	const BTN_LEFT: u32 = 0;
	const BTN_RIGHT: u32 = 1;
	const BTN_CENTER: u32 = 2;

	// kCGEventSourceStateCombinedSessionState / kCGHIDEventTap.
	const SOURCE_COMBINED_SESSION: u32 = 0;
	const HID_EVENT_TAP: u32 = 0;
	// kCGScrollEventUnitPixel.
	const SCROLL_UNIT_PIXEL: u32 = 0;
	// kCGEventSourceUserData.
	const EVENT_SOURCE_USER_DATA_FIELD: u32 = 42;

	#[link(name = "CoreGraphics", kind = "framework")]
	unsafe extern "C" {
		fn CGEventSourceCreate(state_id: u32) -> CgEventSourceRef;
		fn CGEventCreateMouseEvent(
			source: CgEventSourceRef,
			mouse_type: u32,
			position: CgPoint,
			button: u32,
		) -> CgEventRef;
		fn CGEventCreateScrollWheelEvent(
			source: CgEventSourceRef,
			units: u32,
			wheel_count: u32,
			wheel1: i32,
			// `CGEventCreateScrollWheelEvent` is C-variadic (wheel1, ...); wheel2/wheel3
			// are passed as varargs. Declaring fixed-arity is ABI-unsound on arm64.
			...
		) -> CgEventRef;
		fn CGEventCreateKeyboardEvent(
			source: CgEventSourceRef,
			keycode: u16,
			key_down: bool,
		) -> CgEventRef;
		fn CGEventKeyboardSetUnicodeString(event: CgEventRef, length: usize, string: *const u16);
		fn CGEventSetFlags(event: CgEventRef, flags: u64);
		fn CGEventSetIntegerValueField(event: CgEventRef, field: u32, value: i64);
		fn CGEventPost(tap: u32, event: CgEventRef);
		fn CGEventCreate(source: CgEventSourceRef) -> CgEventRef;
		fn CGEventGetLocation(event: CgEventRef) -> CgPoint;
		fn CGWarpMouseCursorPosition(new_cursor_position: CgPoint) -> i32;
		fn CFRelease(cf: *const c_void);
	}

	const fn button_codes(button: MouseButton, down: bool) -> (u32, u32) {
		match button {
			MouseButton::Left => (if down { LEFT_DOWN } else { LEFT_UP }, BTN_LEFT),
			MouseButton::Right => (if down { RIGHT_DOWN } else { RIGHT_UP }, BTN_RIGHT),
			MouseButton::Center => (if down { OTHER_DOWN } else { OTHER_UP }, BTN_CENTER),
		}
	}

	/// CGEvent-backed sink. Holds an event source for the session.
	pub struct MacEventSink {
		source: CgEventSourceRef,
	}

	impl MacEventSink {
		fn new() -> Self {
			// SAFETY: `CGEventSourceCreate` returns an owned source (or null,
			// which CGEvent creation tolerates); released on drop.
			let source = unsafe { CGEventSourceCreate(SOURCE_COMBINED_SESSION) };
			Self { source }
		}

		fn post_mouse(&self, at: LogicalPoint, event_type: u32, button: u32) {
			let position = CgPoint { x: at.x, y: at.y };
			// SAFETY: `source` is the owned event source; the created event is
			// tagged, posted, and released exactly once.
			unsafe {
				let event = CGEventCreateMouseEvent(self.source, event_type, position, button);
				if !event.is_null() {
					CGEventSetIntegerValueField(
						event,
						EVENT_SOURCE_USER_DATA_FIELD,
						SKC_EVENT_USER_DATA,
					);
					CGEventPost(HID_EVENT_TAP, event);
					CFRelease(event.cast_const());
				}
			}
		}
	}

	impl Drop for MacEventSink {
		fn drop(&mut self) {
			if !self.source.is_null() {
				// SAFETY: `source` is owned, non-null, and not used after release.
				unsafe { CFRelease(self.source.cast_const()) };
			}
		}
	}

	impl EventSink for MacEventSink {
		fn move_cursor(&mut self, to: LogicalPoint) {
			// `CGWarpMouseCursorPosition` reliably relocates the hardware cursor
			// (a bare mouseMoved event does not); the moved event then notifies
			// apps of the hover at the new point.
			let position = CgPoint { x: to.x, y: to.y };
			// SAFETY: pure Core Graphics cursor warp to a point; no ownership.
			unsafe { CGWarpMouseCursorPosition(position) };
			self.post_mouse(to, MOUSE_MOVED, BTN_LEFT);
		}

		fn mouse_button(&mut self, at: LogicalPoint, button: MouseButton, down: bool) {
			let (event_type, code) = button_codes(button, down);
			self.post_mouse(at, event_type, code);
		}

		fn scroll(&mut self, dx: f64, dy: f64) {
			// SAFETY: created scroll event is tagged, posted, and released exactly once.
			unsafe {
				let event = CGEventCreateScrollWheelEvent(
					self.source,
					SCROLL_UNIT_PIXEL,
					2,
					dy as i32,
					dx as i32,
				);
				if !event.is_null() {
					CGEventSetIntegerValueField(
						event,
						EVENT_SOURCE_USER_DATA_FIELD,
						SKC_EVENT_USER_DATA,
					);
					CGEventPost(HID_EVENT_TAP, event);
					CFRelease(event.cast_const());
				}
			}
		}

		fn type_unicode(&mut self, text: &str) {
			for chunk in utf16_chunks(text, MAX_UNICODE_EVENT_UNITS) {
				// SAFETY: down/up keyboard events are created, tagged, populated with the
				// UTF-16 chunk (valid for the call), posted, and released once each.
				unsafe {
					for down in [true, false] {
						let event = CGEventCreateKeyboardEvent(self.source, 0, down);
						if event.is_null() {
							continue;
						}
						CGEventSetIntegerValueField(
							event,
							EVENT_SOURCE_USER_DATA_FIELD,
							SKC_EVENT_USER_DATA,
						);
						CGEventKeyboardSetUnicodeString(event, chunk.len(), chunk.as_ptr());
						CGEventPost(HID_EVENT_TAP, event);
						CFRelease(event.cast_const());
					}
				}
			}
		}

		fn key(&mut self, code: u16, down: bool) {
			self.key_with_flags(code, down, 0);
		}

		fn key_with_flags(&mut self, code: u16, down: bool, flags: u64) {
			// SAFETY: created keyboard event is tagged, flagged, posted, and released once.
			unsafe {
				let event = CGEventCreateKeyboardEvent(self.source, code, down);
				if !event.is_null() {
					CGEventSetIntegerValueField(
						event,
						EVENT_SOURCE_USER_DATA_FIELD,
						SKC_EVENT_USER_DATA,
					);
					CGEventSetFlags(event, flags);
					CGEventPost(HID_EVENT_TAP, event);
					CFRelease(event.cast_const());
				}
			}
		}
	}

	/// Construct an [`InputController`] backed by real `CGEvent`s — only when
	/// Accessibility is granted.
	///
	/// # Errors
	/// Returns [`PermissionError`] when Accessibility is not granted; no event
	/// source is created and no input can be posted.
	pub fn guarded_controller() -> Result<InputController<MacEventSink>, PermissionError> {
		require_accessibility_for_input()?;
		Ok(InputController::new(MacEventSink::new()))
	}

	/// Read the current global cursor position in logical points (top-left
	/// origin). Used to verify mouse-move injection without clicking.
	#[must_use]
	pub fn current_cursor_position() -> LogicalPoint {
		// SAFETY: `CGEventCreate(null)` returns an event whose location is the
		// current cursor; it is released after the read.
		unsafe {
			let event = CGEventCreate(std::ptr::null_mut());
			if event.is_null() {
				return LogicalPoint { x: 0.0, y: 0.0 };
			}
			let location = CGEventGetLocation(event);
			CFRelease(event.cast_const());
			LogicalPoint { x: location.x, y: location.y }
		}
	}
}

#[cfg(test)]
mod tests {
	use super::{
		EventSink, InputController, InputError, MOD_FLAG_COMMAND, MOD_FLAG_SHIFT, MouseButton,
		SinkOp, key_code_for, modifier_flag_for, utf16_chunks,
	};
	use crate::computer::coords::{LogicalPoint, NormalizedDisplay};

	#[derive(Default)]
	struct RecordingSink {
		ops:        Vec<SinkOp>,
		key_events: Vec<(u16, bool, u64)>,
	}

	impl EventSink for RecordingSink {
		fn move_cursor(&mut self, to: LogicalPoint) {
			self.ops.push(SinkOp::Move(to));
		}

		fn mouse_button(&mut self, at: LogicalPoint, button: MouseButton, down: bool) {
			self.ops.push(SinkOp::Button { at, button, down });
		}

		fn scroll(&mut self, dx: f64, dy: f64) {
			self.ops.push(SinkOp::Scroll { dx, dy });
		}

		fn type_unicode(&mut self, text: &str) {
			self.ops.push(SinkOp::TypeUnicode(text.to_string()));
		}

		fn key(&mut self, code: u16, down: bool) {
			self.ops.push(SinkOp::Key { code, down });
		}

		fn key_with_flags(&mut self, code: u16, down: bool, flags: u64) {
			self.key_events.push((code, down, flags));
			self.key(code, down);
		}
	}

	fn display() -> NormalizedDisplay {
		// 200x100 physical px at 2x => clicks map to logical /2.
		NormalizedDisplay::new(200, 100, 2.0, 2.0, 0.0, 0.0)
	}

	#[test]
	fn click_moves_then_presses_and_releases_at_logical_point() {
		let mut c = InputController::new(RecordingSink::default());
		c.click(&display(), 100.0, 50.0, MouseButton::Left).unwrap();
		let at = LogicalPoint { x: 50.0, y: 25.0 };
		assert_eq!(c.into_ops(), vec![
			SinkOp::Move(at),
			SinkOp::Button { at, button: MouseButton::Left, down: true },
			SinkOp::Button { at, button: MouseButton::Left, down: false },
		]);
	}

	#[test]
	fn double_click_emits_two_press_release_pairs() {
		let mut c = InputController::new(RecordingSink::default());
		c.double_click(&display(), 10.0, 10.0, MouseButton::Left)
			.unwrap();
		let downs = c
			.ops_ref()
			.iter()
			.filter(|op| matches!(op, SinkOp::Button { down: true, .. }))
			.count();
		let ups = c
			.ops_ref()
			.iter()
			.filter(|op| matches!(op, SinkOp::Button { down: false, .. }))
			.count();
		assert_eq!((downs, ups), (2, 2));
		assert!(!c.has_held_buttons());
	}

	#[test]
	fn drag_releases_button_and_leaves_none_held() {
		let mut c = InputController::new(RecordingSink::default());
		c.drag(&display(), 0.0, 0.0, 100.0, 50.0, MouseButton::Left)
			.unwrap();
		assert!(!c.has_held_buttons());
		let ops = c.into_ops();
		assert_eq!(ops.first(), Some(&SinkOp::Move(LogicalPoint { x: 0.0, y: 0.0 })));
		assert_eq!(
			ops.last(),
			Some(&SinkOp::Button {
				at:     LogicalPoint { x: 50.0, y: 25.0 },
				button: MouseButton::Left,
				down:   false,
			})
		);
	}

	#[test]
	fn drag_to_out_of_bounds_releases_the_held_button() {
		let mut c = InputController::new(RecordingSink::default());
		let err = c
			.drag(&display(), 0.0, 0.0, 999.0, 0.0, MouseButton::Left)
			.unwrap_err();
		assert!(matches!(err, InputError::Coord(_)));
		// Button was pressed then released on the error path; none left held.
		assert!(!c.has_held_buttons());
		let releases = c
			.ops_ref()
			.iter()
			.filter(|op| matches!(op, SinkOp::Button { down: false, .. }))
			.count();
		assert_eq!(releases, 1);
	}

	#[test]
	fn release_all_releases_a_stuck_button() {
		let mut c = InputController::new(RecordingSink::default());
		// Press without releasing by starting a drag whose destination is invalid
		// is covered above; here force a held state via a press through click then
		// simulate a held button using a manual press path.
		c.move_to(&display(), 10.0, 10.0).unwrap();
		c.press_for_test(MouseButton::Left);
		assert!(c.has_held_buttons());
		c.release_all();
		assert!(!c.has_held_buttons());
		assert!(matches!(c.ops_ref().last(), Some(SinkOp::Button { down: false, .. })));
		// release_all is idempotent.
		c.release_all();
		assert!(!c.has_held_buttons());
	}

	#[test]
	fn move_out_of_bounds_errors_without_emitting_move() {
		let mut c = InputController::new(RecordingSink::default());
		let err = c.move_to(&display(), 200.0, 0.0).unwrap_err();
		assert!(matches!(err, InputError::Coord(_)));
		assert!(c.ops_ref().is_empty());
	}

	#[test]
	fn keypress_maps_names_and_rejects_unknown() {
		let mut c = InputController::new(RecordingSink::default());
		c.keypress(&["enter".to_string(), "tab".to_string()])
			.unwrap();
		assert_eq!(c.ops_ref(), &[
			SinkOp::Key { code: 36, down: true },
			SinkOp::Key { code: 36, down: false },
			SinkOp::Key { code: 48, down: true },
			SinkOp::Key { code: 48, down: false },
		]);
		let err = c
			.keypress(&["definitely-not-a-key".to_string()])
			.unwrap_err();
		assert!(matches!(err, InputError::UnknownKey(_)));
	}

	#[test]
	fn type_text_forwards_unicode() {
		let mut c = InputController::new(RecordingSink::default());
		c.type_text("héllo");
		assert_eq!(c.into_ops(), vec![SinkOp::TypeUnicode("héllo".to_string())]);
	}

	#[test]
	fn key_code_table_covers_common_names() {
		assert_eq!(key_code_for("Return"), Some(36));
		assert_eq!(key_code_for("ESC"), Some(53));
		assert_eq!(key_code_for("up"), Some(126));
		assert_eq!(key_code_for("cmd"), Some(55));
		assert_eq!(key_code_for("Meta"), Some(55));
		assert_eq!(key_code_for("shift"), Some(56));
		assert_eq!(key_code_for("ctrl"), Some(59));
		assert_eq!(key_code_for("option"), Some(58));
		assert_eq!(key_code_for("a"), Some(0));
		assert_eq!(key_code_for("C"), Some(8));
		assert_eq!(key_code_for("0"), Some(29));
		assert_eq!(key_code_for("f12"), Some(111));
		assert_eq!(key_code_for(" "), Some(49));
		assert_eq!(key_code_for("nope"), None);
		assert_eq!(modifier_flag_for(55), MOD_FLAG_COMMAND);
		assert_eq!(modifier_flag_for(0), 0);
	}

	#[test]
	fn keypress_holds_modifiers_with_flags_and_validates_atomically() {
		let mut c = InputController::new(RecordingSink::default());
		// Unknown key anywhere in the chord emits zero events.
		let err = c
			.keypress(&["cmd".to_string(), "definitely-not-a-key".to_string()])
			.unwrap_err();
		assert!(matches!(err, InputError::UnknownKey(_)));
		assert!(c.ops_ref().is_empty());

		// Cmd+Shift+D holds modifiers with combined flags and releases in reverse
		// order.
		c.keypress(&["Cmd".to_string(), "Shift".to_string(), "D".to_string()])
			.unwrap();
		assert!(!c.has_held_keys());
		assert_eq!(c.sink.key_events, vec![
			(55, true, MOD_FLAG_COMMAND),
			(56, true, MOD_FLAG_COMMAND | MOD_FLAG_SHIFT),
			(2, true, MOD_FLAG_COMMAND | MOD_FLAG_SHIFT),
			(2, false, MOD_FLAG_COMMAND | MOD_FLAG_SHIFT),
			(56, false, MOD_FLAG_COMMAND),
			(55, false, 0),
		]);
	}

	#[test]
	fn release_all_clears_held_keys() {
		let mut c = InputController::new(RecordingSink::default());
		c.press_key(55, MOD_FLAG_COMMAND);
		c.press_key(56, MOD_FLAG_COMMAND | MOD_FLAG_SHIFT);
		assert!(c.has_held_keys());
		c.release_all();
		assert!(!c.has_held_keys());
		assert_eq!(c.sink.key_events[2..], [(56, false, 0), (55, false, 0)]);
	}

	#[test]
	fn utf16_chunks_respects_limit_and_surrogate_pairs() {
		// 19 ASCII units + 1 emoji (2 UTF-16 units) must not split the surrogate pair.
		let text = format!("{}😀tail", "a".repeat(19));
		let chunks = utf16_chunks(&text, 20);
		assert_eq!(chunks.len(), 2);
		assert_eq!(chunks[0].len(), 19);
		assert_eq!(chunks[1].len(), 6); // 2 (emoji) + 4 ("tail")
		let rejoined: Vec<u16> = chunks.into_iter().flatten().collect();
		assert_eq!(String::from_utf16(&rejoined).unwrap(), text);
	}

	// Test-only helpers on the controller.
	impl InputController<RecordingSink> {
		fn into_ops(self) -> Vec<SinkOp> {
			self.sink.ops
		}

		fn ops_ref(&self) -> &[SinkOp] {
			&self.sink.ops
		}

		fn press_for_test(&mut self, button: MouseButton) {
			let at = self.cursor();
			self.press(at, button);
		}
	}
}

#[cfg(all(test, target_os = "macos"))]
mod live_tests {
	use super::{MouseButton, current_cursor_position, guarded_controller};
	use crate::computer::capture::capture_primary_display;

	/// Fires a real cursor move (no clicks/keys) and reads the position back to
	/// prove the CGEvent input pipeline works end to end. Ignored by default;
	/// run with `--ignored` on a macOS host with Accessibility granted.
	#[test]
	#[ignore = "moves the real cursor; needs macOS + Accessibility granted"]
	fn cursor_move_lands_near_target() {
		let frame = capture_primary_display().expect("capture (Screen Recording) should be granted");
		let display = frame.display;
		let Ok(mut controller) = guarded_controller() else {
			panic!("Accessibility must be granted for input injection");
		};

		// Target the display center — a safe interior point, well away from edges.
		let target_px = f64::from(display.width_px) / 2.0;
		let target_py = f64::from(display.height_px) / 2.0;
		controller
			.move_to(&display, target_px, target_py)
			.expect("move_to should succeed");

		let expected = display
			.to_logical_point(target_px, target_py)
			.expect("center is in bounds");
		let pos = current_cursor_position();
		let dx = (pos.x - expected.x).abs();
		let dy = (pos.y - expected.y).abs();
		assert!(
			dx <= 2.0 && dy <= 2.0,
			"cursor landed at ({}, {}), expected ~({}, {})",
			pos.x,
			pos.y,
			expected.x,
			expected.y
		);
		assert_eq!(controller.cursor(), expected);
		// We only moved the cursor; nothing should be held.
		assert!(!controller.has_held_buttons());
		let _ = MouseButton::Left; // keep the import meaningful for future click tests
	}

	/// Durable output directory for G005 live-acceptance artifacts. Override
	/// with `COMPUTER_USE_ACCEPTANCE_DIR`; defaults to
	/// `<repo-root>/.skc/voyage/artifacts/g005`.
	fn acceptance_artifacts_dir() -> std::path::PathBuf {
		if let Ok(dir) = std::env::var("COMPUTER_USE_ACCEPTANCE_DIR") {
			return std::path::PathBuf::from(dir);
		}
		std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.skc/voyage/artifacts/g005")
	}

	/// G005 acceptance drill: drives all nine primitives through the gated
	/// execute_input path against the focused frontmost app, then waits for a
	/// human kill-switch press and proves input is blocked afterward.
	#[test]
	#[ignore = "live G005: drives the focused app + needs a human hotkey press"]
	fn all_nine_acceptance_drill() {
		use std::{thread::sleep, time::Duration};

		use crate::computer::{
			capture::capture_primary_display,
			executor::{InputAction, MacDisplayContext, MacPermissionGate, execute_input},
			hotkey,
			supervisor::Supervisor,
		};

		assert!(hotkey::start(), "kill-switch hotkey listener must be live");
		let frame = capture_primary_display().expect("Screen Recording granted"); // primitive 1: screenshot
		let display = frame.display;
		let perms = MacPermissionGate;
		let dctx = MacDisplayContext;
		let cancel = || false;
		let cx = f64::from(display.width_px) * 0.5;
		let cy = f64::from(display.height_px) * 0.42;

		// Persist the pre-input frame as durable live-proof (primitive 1).
		let artifacts = acceptance_artifacts_dir();
		std::fs::create_dir_all(&artifacts).expect("create acceptance artifacts dir");
		std::fs::write(artifacts.join("g005-before.png"), &frame.png)
			.expect("write before screenshot");

		let act = |action: InputAction| {
			// Stand in for the listener's periodic heartbeat so input_allowed stays fresh.
			Supervisor::global().heartbeat();
			let mut controller = guarded_controller().expect("Accessibility granted");
			execute_input(
				&action,
				Supervisor::global(),
				&perms,
				&dctx,
				None,
				&display,
				&mut controller,
				&cancel,
			)
			.expect("gated action should succeed");
			sleep(Duration::from_millis(350));
		};

		act(InputAction::Move { x: cx, y: cy }); // 2 move
		act(InputAction::Click { x: cx, y: cy, button: MouseButton::Left }); // 3 click (focus body)
		act(InputAction::Type { text: "COMPUTER_USE_E2E sayknow ".to_string() }); // 4 type
		act(InputAction::Keypress { keys: vec!["return".to_string()] }); // 5 keypress
		act(InputAction::Type { text: "line two alpha beta gamma delta epsilon".to_string() });
		act(InputAction::DoubleClick { x: cx, y: cy, button: MouseButton::Left }); // 6 double_click
		act(InputAction::Drag {
			x:      cx - 120.0,
			y:      cy,
			to_x:   cx + 120.0,
			to_y:   cy,
			button: MouseButton::Left,
		}); // 7 drag
		act(InputAction::Scroll { x: cx, y: cy, scroll_x: 0.0, scroll_y: -120.0 }); // 8 scroll
		act(InputAction::Wait { ms: 300 }); // 9 wait

		println!(">>> KILL-SWITCH DRILL: press Control+Option+Command+Escape now (within ~60s) <<<");
		for _ in 0..300 {
			if Supervisor::global().is_suspended() {
				break;
			}
			sleep(Duration::from_millis(200));
		}
		assert!(
			Supervisor::global().is_suspended(),
			"kill-switch should latch after you press the hotkey"
		);

		// Prove input is blocked after the kill-switch, until a user-only reset.
		let mut controller = guarded_controller().expect("Accessibility granted");
		let blocked = execute_input(
			&InputAction::Move { x: cx, y: cy },
			Supervisor::global(),
			&perms,
			&dctx,
			None,
			&display,
			&mut controller,
			&cancel,
		);
		assert!(blocked.is_err(), "input must be blocked while suspended");

		// Capture + persist the post-kill-switch frame and a transcript so the
		// G004 mandatory computer red-team suite has durable native proof on disk.
		let after = capture_primary_display().expect("Screen Recording granted");
		std::fs::write(artifacts.join("g005-after-killswitch.png"), &after.png)
			.expect("write post-kill-switch screenshot");
		let manifest = serde_json::json!({
			"schemaVersion": 1,
			"kind": "computer-use-acceptance",
			"surface": "native",
			"hotkey": "Control+Option+Command+Escape",
			"display": {
				"widthPx": display.width_px,
				"heightPx": display.height_px,
				"epoch": frame.display_epoch
			},
			"primitives": [
				"screenshot",
				"move",
				"click",
				"type",
				"keypress",
				"double_click",
				"drag",
				"scroll",
				"wait"
			],
			"killSwitch": { "latched": true, "blockedFurtherInput": true },
			"artifacts": {
				"before": "g005-before.png",
				"afterKillSwitch": "g005-after-killswitch.png"
			}
		});
		std::fs::write(
			artifacts.join("g005-manifest.json"),
			serde_json::to_vec_pretty(&manifest).expect("serialize manifest"),
		)
		.expect("write acceptance manifest");
		println!("G005 artifacts written to {}", artifacts.display());
		Supervisor::global().reset();
		println!(
			"G005 PASS: all nine primitives executed; kill-switch latched and blocked further input."
		);
	}
}
