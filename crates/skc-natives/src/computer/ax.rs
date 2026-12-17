//! macOS Accessibility (AX) element inspection and background element actions.
//!
//! Enables Freefall-inspired Background mode inside SKC's native `computer`
//! controller:
//! - Inspects one target app (specified by name/bundle id/PID, or the frontmost
//!   app) and assigns `#1..#N` IDs to actionable elements.
//! - Excludes and blocks password/secure fields (`AXSecureTextField`) from both
//!   inspection and mutation; secure field values are never read.
//! - Re-verifies live element identity (PID, role, secure state, enabled state)
//!   before executing `ax_press`, `ax_type`, or `ax_focus` via Accessibility
//!   without moving the user's real cursor or stealing window focus.

use std::fmt;

/// Default maximum elements returned by [`inspect_elements`].
pub const DEFAULT_ELEMENT_LIMIT: usize = 80;
/// Hard ceiling on elements returned per snapshot.
pub const MAX_ELEMENT_LIMIT: usize = 200;
/// Hard ceiling on AX nodes visited during one DFS walk.
pub const MAX_DFS_NODES: usize = 4_000;
/// Maximum preview characters captured from a non-secure element's `AXValue`.
pub const MAX_VALUE_PREVIEW_CHARS: usize = 120;
/// Maximum characters collected from an enclosing dialog's static text.
pub const MAX_DIALOG_TEXT_CHARS: usize = 240;

const TEXT_ROLES: &[&str] = &["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"];
const PRESS_ROLES: &[&str] = &[
	"AXButton",
	"AXCheckBox",
	"AXRadioButton",
	"AXMenuItem",
	"AXMenuButton",
	"AXPopUpButton",
	"AXLink",
	"AXDisclosureTriangle",
	"AXMenuBarItem",
	"AXTab",
];
const DIALOG_ROLES: &[&str] = &["AXSheet", "AXDialog"];
const DIALOG_SUBROLES: &[&str] = &["AXDialog", "AXSystemDialog", "AXFloatingWindow"];
const STRUCTURAL_CONTAINER_ROLES: &[&str] = &[
	"AXApplication",
	"AXWindow",
	"AXGroup",
	"AXScrollArea",
	"AXSplitGroup",
	"AXLayoutArea",
	"AXToolbar",
	"AXWebArea",
	"AXList",
	"AXOutline",
	"AXTable",
	"AXMenuBar",
	"AXMenu",
];

/// Whether a node's role or subrole represents a password/secure text field.
/// Secure fields and their descendants are never read, listed, or mutated.
#[must_use]
pub const fn is_secure_field(role: &str, subrole: &str) -> bool {
	role.eq_ignore_ascii_case("AXSecureTextField")
		|| subrole.eq_ignore_ascii_case("AXSecureTextField")
}

/// Whether a role is a text input role.
#[must_use]
pub fn is_text_role(role: &str) -> bool {
	TEXT_ROLES.contains(&role)
}

/// Whether a role is directly actionable (text, button/control, or cell/row).
#[must_use]
pub fn is_actionable_role(role: &str) -> bool {
	TEXT_ROLES.contains(&role) || PRESS_ROLES.contains(&role) || matches!(role, "AXCell" | "AXRow")
}

/// Whether a node is a dialog/sheet container whose text provides safety
/// context.
#[must_use]
pub fn is_dialog_container(role: &str, subrole: &str) -> bool {
	DIALOG_ROLES.contains(&role) || DIALOG_SUBROLES.contains(&subrole)
}

/// Whether a node should be skipped as a non-interactive structural wrapper.
#[must_use]
pub fn is_structural_container(role: &str) -> bool {
	STRUCTURAL_CONTAINER_ROLES.contains(&role)
}

/// Truncate a string cleanly to at most `max_chars` characters, collapsing
/// newlines/tabs to spaces so output stays single-line and bounded.
#[must_use]
pub fn sanitize_preview(raw: &str, max_chars: usize) -> String {
	let collapsed: String = raw
		.chars()
		.map(|c| {
			if c == '\n' || c == '\r' || c == '\t' {
				' '
			} else {
				c
			}
		})
		.collect();
	let trimmed = collapsed.trim();
	if trimmed.chars().count() <= max_chars {
		return trimmed.to_string();
	}
	let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
	out.push('…');
	out
}

/// Clamp a caller-supplied element limit to `[1, MAX_ELEMENT_LIMIT]`.
#[must_use]
pub fn clamp_element_limit(limit: Option<u32>) -> usize {
	match limit {
		Some(0) => 1,
		Some(n) => (n as usize).min(MAX_ELEMENT_LIMIT),
		None => DEFAULT_ELEMENT_LIMIT,
	}
}

/// Sort priority key for ordering AX elements: enabled actionable elements
/// first, then enabled others, then disabled; ties broken top-to-bottom,
/// left-to-right.
#[must_use]
pub fn element_sort_key(actionable: bool, enabled: bool, x: f64, y: f64) -> (u8, i64, i64) {
	let tier = match (actionable, enabled) {
		(true, true) => 0,
		(false, true) => 1,
		(true, false) => 2,
		(false, false) => 3,
	};
	// Quantize to 4-point rows so elements on the same visual line sort
	// left-to-right.
	let row = (y / 4.0).round() as i64;
	let col = x.round() as i64;
	(tier, row, col)
}

/// Metadata for one inspected AX element (serializable across N-API).
#[derive(Debug, Clone, PartialEq)]
pub struct AxElementRecord {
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

/// Complete snapshot returned by [`inspect_elements`].
#[derive(Debug, Clone, PartialEq)]
pub struct AxSnapshotRecord {
	pub snapshot_id: u32,
	pub app_name:    String,
	pub bundle_id:   Option<String>,
	pub pid:         i32,
	pub truncated:   bool,
	pub elements:    Vec<AxElementRecord>,
}

/// Result of a background AX mutation (`ax_press`, `ax_type`, `ax_focus`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AxActionRecord {
	pub snapshot_id: u32,
	pub element_id:  u32,
	pub role:        String,
	pub label:       String,
	pub app_name:    String,
	pub pid:         i32,
}

/// Failure modes for Accessibility inspection and background actions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AxError {
	/// Target application was not running or could not be resolved.
	AppNotFound(String),
	/// Snapshot or element ID is unknown, evicted, or changed since inspection.
	ElementStale(String),
	/// Target element is a password/secure field (blocked by security policy).
	SecureFieldBlocked,
	/// Target element is currently disabled (`AXEnabled == false`).
	ElementDisabled(String),
	/// AX API call failed (e.g. non-settable value or unsupported action).
	ActionFailed(String),
}

impl AxError {
	#[must_use]
	pub const fn code(&self) -> &'static str {
		match self {
			Self::AppNotFound(_) => "COMPUTER_APP_NOT_FOUND",
			Self::ElementStale(_) => "COMPUTER_ELEMENT_STALE",
			Self::SecureFieldBlocked => "COMPUTER_SECURE_FIELD_BLOCKED",
			Self::ElementDisabled(_) => "COMPUTER_ELEMENT_DISABLED",
			Self::ActionFailed(_) => "COMPUTER_AX_FAILED",
		}
	}
}

impl fmt::Display for AxError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::AppNotFound(msg) => write!(f, "target application not found: {msg}"),
			Self::ElementStale(msg) => write!(f, "accessibility element is stale: {msg}"),
			Self::SecureFieldBlocked => {
				write!(f, "password and secure text fields are blocked from accessibility access")
			},
			Self::ElementDisabled(msg) => write!(f, "accessibility element is disabled: {msg}"),
			Self::ActionFailed(msg) => write!(f, "accessibility action failed: {msg}"),
		}
	}
}

impl std::error::Error for AxError {}

/// Verify live element state against its inspected snapshot. Pure helper so
/// stale/secure/disabled invariants are unit-tested without live macOS windows.
///
/// # Errors
/// Returns [`AxError::SecureFieldBlocked`], [`AxError::ElementStale`], or
/// [`AxError::ElementDisabled`].
pub fn verify_live_element_state(
	expected_pid: i32,
	expected_role: &str,
	live_pid: Option<i32>,
	live_role: &str,
	live_subrole: &str,
	live_enabled: bool,
) -> Result<(), AxError> {
	if is_secure_field(live_role, live_subrole) {
		return Err(AxError::SecureFieldBlocked);
	}
	if live_pid != Some(expected_pid) {
		return Err(AxError::ElementStale(format!(
			"element pid changed (expected {expected_pid}, got {live_pid:?})"
		)));
	}
	if live_role.is_empty() || live_role != expected_role {
		return Err(AxError::ElementStale(format!(
			"element role changed (expected '{expected_role}', got '{live_role}')"
		)));
	}
	if !live_enabled {
		return Err(AxError::ElementDisabled(format!("element '{expected_role}' is disabled")));
	}
	Ok(())
}

/// Resolved macOS application identity from `LaunchServices` (`lsappinfo`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppIdentity {
	pub pid:       i32,
	pub app_name:  String,
	pub bundle_id: Option<String>,
}

/// Match a running application in `lsappinfo list` output.
///
/// Matches by localized display name, bundle ID, `.app` bundle basename (so
/// English names like `"Calculator"` or `"TextEdit"` still resolve on
/// non-English macOS locales), or executable basename, preferring
/// `"Foreground"` entries when multiple processes match.
#[must_use]
pub fn find_lsappinfo_list_match(stdout: &str, query: &str) -> Option<AppIdentity> {
	let needle = query.trim();
	if needle.is_empty() {
		return None;
	}
	let needle_lower = needle.to_lowercase();
	let stripped_lower = needle_lower.strip_suffix(".app").unwrap_or(&needle_lower);

	let mut best: Option<(u8, AppIdentity)> = None;
	let mut current_name: Option<String> = None;
	let mut current_bundle_id: Option<String> = None;
	let mut current_bundle_path: Option<String> = None;
	let mut current_exec_path: Option<String> = None;
	let mut current_pid: Option<i32> = None;
	let mut current_foreground = false;

	let flush = |best: &mut Option<(u8, AppIdentity)>,
	             name: &mut Option<String>,
	             bundle_id: &mut Option<String>,
	             bundle_path: &mut Option<String>,
	             exec_path: &mut Option<String>,
	             pid: &mut Option<i32>,
	             foreground: &mut bool| {
		let cur_name = name.take();
		let cur_bundle_id = bundle_id.take();
		let cur_bundle_path = bundle_path.take();
		let cur_exec_path = exec_path.take();
		let cur_pid = pid.take();
		let cur_fg = std::mem::take(foreground);
		let Some(pid_val) = cur_pid else {
			return;
		};

		let bundle_file = cur_bundle_path
			.as_deref()
			.and_then(|p| p.trim_end_matches('/').rsplit('/').next());
		let bundle_stem = bundle_file.map(|f| f.strip_suffix(".app").unwrap_or(f));
		let exec_file = cur_exec_path
			.as_deref()
			.and_then(|p| p.trim_end_matches('/').rsplit('/').next());

		let mut match_rank: Option<u8> = None;
		if cur_name
			.as_deref()
			.is_some_and(|n| n.to_lowercase() == needle_lower || n.to_lowercase() == stripped_lower)
			|| cur_bundle_id
				.as_deref()
				.is_some_and(|b| b.to_lowercase() == needle_lower)
		{
			match_rank = Some(0);
		} else if bundle_file.is_some_and(|f| f.to_lowercase() == needle_lower)
			|| bundle_stem.is_some_and(|s| s.to_lowercase() == stripped_lower)
		{
			match_rank = Some(1);
		} else if exec_file.is_some_and(|e| e.to_lowercase() == stripped_lower) {
			match_rank = Some(2);
		}

		if let Some(rank) = match_rank {
			let score = rank * 2 + u8::from(!cur_fg);
			if best
				.as_ref()
				.is_none_or(|(best_score, _)| score < *best_score)
			{
				*best = Some((score, AppIdentity {
					pid:       pid_val,
					app_name:  cur_name.unwrap_or_else(|| format!("pid:{pid_val}")),
					bundle_id: cur_bundle_id,
				}));
			}
		}
	};

	for line in stdout.lines() {
		let trimmed = line.trim();
		// Entry headers start with `<digits>) "<name>" ASN:...`.
		if let Some(after_paren) = trimmed
			.split_once(") ")
			.filter(|(idx, _)| !idx.is_empty() && idx.bytes().all(|b| b.is_ascii_digit()))
			.map(|(_, rest)| rest.trim_start())
		{
			flush(
				&mut best,
				&mut current_name,
				&mut current_bundle_id,
				&mut current_bundle_path,
				&mut current_exec_path,
				&mut current_pid,
				&mut current_foreground,
			);
			if let Some(rest) = after_paren.strip_prefix('"')
				&& let Some(end) = rest.find('"')
			{
				let candidate = &rest[..end];
				if !candidate.is_empty() {
					current_name = Some(candidate.to_string());
				}
			}
			continue;
		}
		if let Some(rest) = trimmed.strip_prefix("bundleID=") {
			let cleaned = rest.trim().trim_matches('"');
			if !cleaned.is_empty() && cleaned != "[ NULL ]" {
				current_bundle_id = Some(cleaned.to_string());
			}
		} else if let Some(rest) = trimmed.strip_prefix("bundle path=") {
			let cleaned = rest.trim().trim_matches('"');
			if !cleaned.is_empty() && cleaned != "[ NULL ]" {
				current_bundle_path = Some(cleaned.to_string());
			}
		} else if let Some(rest) = trimmed.strip_prefix("executable path=") {
			let cleaned = rest.trim().trim_matches('"');
			if !cleaned.is_empty() && cleaned != "[ NULL ]" {
				current_exec_path = Some(cleaned.to_string());
			}
		} else if let Some(rest) = trimmed.strip_prefix("pid = ") {
			let num = rest.split_whitespace().next().unwrap_or("");
			if let Ok(parsed) = num.parse::<i32>()
				&& parsed > 0
			{
				current_pid = Some(parsed);
			}
			if rest.contains(r#"type="Foreground""#) {
				current_foreground = true;
			}
		}
	}

	flush(
		&mut best,
		&mut current_name,
		&mut current_bundle_id,
		&mut current_bundle_path,
		&mut current_exec_path,
		&mut current_pid,
		&mut current_foreground,
	);
	best.map(|(_, identity)| identity)
}

#[cfg(target_os = "macos")]
pub use mac::{ax_focus, ax_press, ax_type, inspect_elements};

#[cfg(target_os = "macos")]
mod mac {
	use std::{
		collections::{HashMap, VecDeque},
		ffi::{c_char, c_void},
		process::Command,
		sync::{
			Mutex, OnceLock,
			atomic::{AtomicU32, Ordering},
		},
	};

	use super::{
		AppIdentity, AxActionRecord, AxElementRecord, AxError, AxSnapshotRecord, MAX_DFS_NODES,
		MAX_DIALOG_TEXT_CHARS, MAX_VALUE_PREVIEW_CHARS, clamp_element_limit, element_sort_key,
		find_lsappinfo_list_match, is_actionable_role, is_dialog_container, is_secure_field,
		is_structural_container, sanitize_preview, verify_live_element_state,
	};

	const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
	const K_AX_ERROR_SUCCESS: i32 = 0;
	const K_AX_VALUE_TYPE_CG_POINT: u32 = 1;
	const K_AX_VALUE_TYPE_CG_SIZE: u32 = 2;
	const MAX_CACHED_SNAPSHOTS: usize = 4;

	#[repr(C)]
	#[derive(Clone, Copy, Default)]
	struct CgPoint {
		x: f64,
		y: f64,
	}

	#[repr(C)]
	#[derive(Clone, Copy, Default)]
	struct CgSize {
		width:  f64,
		height: f64,
	}

	#[link(name = "CoreFoundation", kind = "framework")]
	unsafe extern "C" {
		static kCFBooleanTrue: *const c_void;
		fn CFRetain(cf: *const c_void) -> *const c_void;
		fn CFRelease(cf: *const c_void);
		fn CFEqual(cf1: *const c_void, cf2: *const c_void) -> u8;
		fn CFGetTypeID(cf: *const c_void) -> u64;
		fn CFStringGetTypeID() -> u64;
		fn CFArrayGetTypeID() -> u64;
		fn CFBooleanGetTypeID() -> u64;
		fn CFStringCreateWithBytes(
			alloc: *const c_void,
			bytes: *const u8,
			num_bytes: isize,
			encoding: u32,
			is_external_representation: u8,
		) -> *const c_void;
		fn CFStringGetLength(the_string: *const c_void) -> isize;
		fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
		fn CFStringGetCString(
			the_string: *const c_void,
			buffer: *mut c_char,
			buffer_size: isize,
			encoding: u32,
		) -> bool;
		fn CFArrayGetCount(the_array: *const c_void) -> isize;
		fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
		fn CFBooleanGetValue(boolean: *const c_void) -> u8;
	}

	#[link(name = "ApplicationServices", kind = "framework")]
	unsafe extern "C" {
		fn AXUIElementGetTypeID() -> u64;
		fn AXUIElementCreateSystemWide() -> *const c_void;
		fn AXUIElementCreateApplication(pid: i32) -> *const c_void;
		fn AXUIElementCopyAttributeValue(
			element: *const c_void,
			attribute: *const c_void,
			value: *mut *const c_void,
		) -> i32;
		fn AXUIElementIsAttributeSettable(
			element: *const c_void,
			attribute: *const c_void,
			settable: *mut u8,
		) -> i32;
		fn AXUIElementSetAttributeValue(
			element: *const c_void,
			attribute: *const c_void,
			value: *const c_void,
		) -> i32;
		fn AXUIElementCopyActionNames(element: *const c_void, names: *mut *const c_void) -> i32;
		fn AXUIElementPerformAction(element: *const c_void, action: *const c_void) -> i32;
		fn AXUIElementGetPid(element: *const c_void, pid: *mut i32) -> i32;
		fn AXValueGetTypeID() -> u64;
		fn AXValueGetValue(value: *const c_void, the_type: u32, value_ptr: *mut c_void) -> u8;
	}

	/// Owned CoreFoundation object reference released on Drop.
	struct CfRef {
		ptr: *const c_void,
	}

	// SAFETY: CoreFoundation reference counting (`CFRetain`/`CFRelease`) and
	// `AXUIElementRef` IPC handles are thread-safe to transfer across threads;
	// our cache synchronizes access with a `Mutex`.
	unsafe impl Send for CfRef {}
	// SAFETY: Same as `Send` above; `CfRef` is only accessed through
	// `Mutex`-guarded snapshot operations and immutable CoreFoundation/AX query
	// calls.
	unsafe impl Sync for CfRef {}

	impl CfRef {
		/// Wrap an already-owned (Create/Copy) CF reference.
		const fn take(ptr: *const c_void) -> Option<Self> {
			if ptr.is_null() {
				None
			} else {
				Some(Self { ptr })
			}
		}

		/// Retain a borrowed (Get) CF reference.
		fn retain(ptr: *const c_void) -> Option<Self> {
			if ptr.is_null() {
				None
			} else {
				// SAFETY: `ptr` is a valid non-null CF object; matching release in `Drop`.
				unsafe {
					CFRetain(ptr);
				}
				Some(Self { ptr })
			}
		}

		fn clone_ref(&self) -> Self {
			// SAFETY: `self.ptr` is non-null and owned.
			unsafe {
				CFRetain(self.ptr);
			}
			Self { ptr: self.ptr }
		}

		const fn as_ptr(&self) -> *const c_void {
			self.ptr
		}

		fn type_id(&self) -> u64 {
			// SAFETY: `self.ptr` is a valid CF object.
			unsafe { CFGetTypeID(self.ptr) }
		}

		fn equals(&self, other: &Self) -> bool {
			// SAFETY: both pointers are valid CF objects.
			unsafe { CFEqual(self.ptr, other.ptr) != 0 }
		}
	}

	impl Drop for CfRef {
		fn drop(&mut self) {
			// SAFETY: `self.ptr` was obtained via Create/Copy/CFRetain.
			unsafe {
				CFRelease(self.ptr);
			}
		}
	}

	fn cf_string(text: &str) -> Option<CfRef> {
		let bytes = text.as_bytes();
		let len = isize::try_from(bytes.len()).ok()?;
		// SAFETY: `bytes` is valid UTF-8 for `len` bytes; creates a new CFString.
		let raw = unsafe {
			CFStringCreateWithBytes(
				std::ptr::null(),
				bytes.as_ptr(),
				len,
				K_CF_STRING_ENCODING_UTF8,
				0,
			)
		};
		CfRef::take(raw)
	}

	fn cf_to_string(value: &CfRef) -> Option<String> {
		// SAFETY: checks CoreFoundation type ID before invoking CFString APIs.
		unsafe {
			if value.type_id() != CFStringGetTypeID() {
				return None;
			}
			let len = CFStringGetLength(value.as_ptr());
			let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
			let cap = usize::try_from(max_size).ok()?.max(1);
			let mut buf = vec![0u8; cap];
			if !CFStringGetCString(
				value.as_ptr(),
				buf.as_mut_ptr().cast::<c_char>(),
				isize::try_from(cap).ok()?,
				K_CF_STRING_ENCODING_UTF8,
			) {
				return None;
			}
			let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
			Some(String::from_utf8_lossy(&buf[..nul]).into_owned())
		}
	}

	fn ax_attr(elem: &CfRef, name: &str) -> Option<CfRef> {
		let key = cf_string(name)?;
		let mut out: *const c_void = std::ptr::null();
		// SAFETY: valid AXUIElement + CFString attribute; writes retained ref on
		// success.
		let err = unsafe { AXUIElementCopyAttributeValue(elem.as_ptr(), key.as_ptr(), &raw mut out) };
		if err == K_AX_ERROR_SUCCESS {
			CfRef::take(out)
		} else {
			None
		}
	}

	fn ax_string(elem: &CfRef, name: &str) -> Option<String> {
		let val = ax_attr(elem, name)?;
		cf_to_string(&val)
	}

	fn ax_bool(elem: &CfRef, name: &str) -> Option<bool> {
		let val = ax_attr(elem, name)?;
		// SAFETY: checks CFBoolean type ID before reading value.
		unsafe {
			if val.type_id() == CFBooleanGetTypeID() {
				Some(CFBooleanGetValue(val.as_ptr()) != 0)
			} else {
				None
			}
		}
	}

	fn ax_pid(elem: &CfRef) -> Option<i32> {
		let mut pid: i32 = 0;
		// SAFETY: valid AXUIElement pointer.
		let err = unsafe { AXUIElementGetPid(elem.as_ptr(), &raw mut pid) };
		if err == K_AX_ERROR_SUCCESS && pid > 0 {
			Some(pid)
		} else {
			None
		}
	}

	fn ax_element_attr(elem: &CfRef, name: &str) -> Option<CfRef> {
		let val = ax_attr(elem, name)?;
		// SAFETY: validates AXUIElement type ID.
		unsafe {
			if val.type_id() == AXUIElementGetTypeID() {
				Some(val)
			} else {
				None
			}
		}
	}

	fn ax_element_array(elem: &CfRef, name: &str) -> Vec<CfRef> {
		let Some(arr) = ax_attr(elem, name) else {
			return Vec::new();
		};
		// SAFETY: validates CFArray type ID and retains each AXUIElement item.
		unsafe {
			if arr.type_id() != CFArrayGetTypeID() {
				return Vec::new();
			}
			let ax_type = AXUIElementGetTypeID();
			let count = CFArrayGetCount(arr.as_ptr());
			let mut out = Vec::with_capacity(usize::try_from(count).unwrap_or(0));
			for idx in 0..count {
				let item = CFArrayGetValueAtIndex(arr.as_ptr(), idx);
				if !item.is_null()
					&& CFGetTypeID(item) == ax_type
					&& let Some(retained) = CfRef::retain(item)
				{
					out.push(retained);
				}
			}
			out
		}
	}

	fn ax_actions(elem: &CfRef) -> Vec<String> {
		let mut raw: *const c_void = std::ptr::null();
		// SAFETY: valid AXUIElement; returns retained CFArray of CFString action names.
		let err = unsafe { AXUIElementCopyActionNames(elem.as_ptr(), &raw mut raw) };
		if err != K_AX_ERROR_SUCCESS {
			return Vec::new();
		}
		let Some(arr) = CfRef::take(raw) else {
			return Vec::new();
		};
		// SAFETY: checks CFArray type ID before indexing.
		unsafe {
			if arr.type_id() != CFArrayGetTypeID() {
				return Vec::new();
			}
			let count = CFArrayGetCount(arr.as_ptr());
			let mut out = Vec::with_capacity(usize::try_from(count).unwrap_or(0));
			for idx in 0..count {
				let item = CFArrayGetValueAtIndex(arr.as_ptr(), idx);
				if let Some(retained) = CfRef::retain(item)
					&& let Some(name) = cf_to_string(&retained)
				{
					out.push(name);
				}
			}
			out
		}
	}

	fn ax_frame(elem: &CfRef) -> Option<(f64, f64, f64, f64)> {
		let pos_ref = ax_attr(elem, "AXPosition")?;
		let size_ref = ax_attr(elem, "AXSize")?;
		// SAFETY: validates AXValue type ID before unpacking CGPoint and CGSize.
		unsafe {
			let value_tid = AXValueGetTypeID();
			if pos_ref.type_id() != value_tid || size_ref.type_id() != value_tid {
				return None;
			}
			let mut point = CgPoint::default();
			let mut size = CgSize::default();
			let ok_p = AXValueGetValue(
				pos_ref.as_ptr(),
				K_AX_VALUE_TYPE_CG_POINT,
				(&raw mut point).cast::<c_void>(),
			) != 0;
			let ok_s = AXValueGetValue(
				size_ref.as_ptr(),
				K_AX_VALUE_TYPE_CG_SIZE,
				(&raw mut size).cast::<c_void>(),
			) != 0;
			if ok_p && ok_s && size.width > 0.0 && size.height > 0.0 {
				Some((point.x, point.y, size.width, size.height))
			} else {
				None
			}
		}
	}

	fn ax_is_settable(elem: &CfRef, name: &str) -> bool {
		let Some(key) = cf_string(name) else {
			return false;
		};
		let mut settable: u8 = 0;
		// SAFETY: valid AXUIElement + CFString attribute.
		let err =
			unsafe { AXUIElementIsAttributeSettable(elem.as_ptr(), key.as_ptr(), &raw mut settable) };
		err == K_AX_ERROR_SUCCESS && settable != 0
	}

	fn ax_set_bool_true(elem: &CfRef, name: &str) -> bool {
		let Some(key) = cf_string(name) else {
			return false;
		};
		// SAFETY: `kCFBooleanTrue` is a static CFBoolean constant.
		let err =
			unsafe { AXUIElementSetAttributeValue(elem.as_ptr(), key.as_ptr(), kCFBooleanTrue) };
		err == K_AX_ERROR_SUCCESS
	}

	fn ax_set_string(elem: &CfRef, name: &str, value: &str) -> bool {
		let Some(key) = cf_string(name) else {
			return false;
		};
		let Some(val) = cf_string(value) else {
			return false;
		};
		// SAFETY: valid AXUIElement + CFString attribute + CFString value.
		let err = unsafe { AXUIElementSetAttributeValue(elem.as_ptr(), key.as_ptr(), val.as_ptr()) };
		err == K_AX_ERROR_SUCCESS
	}

	fn ax_perform(elem: &CfRef, action: &str) -> bool {
		let Some(key) = cf_string(action) else {
			return false;
		};
		// SAFETY: valid AXUIElement + CFString action name.
		let err = unsafe { AXUIElementPerformAction(elem.as_ptr(), key.as_ptr()) };
		err == K_AX_ERROR_SUCCESS
	}

	fn parse_lsappinfo(stdout: &str) -> Option<AppIdentity> {
		let mut pid: Option<i32> = None;
		let mut app_name: Option<String> = None;
		let mut bundle_id: Option<String> = None;

		for line in stdout.lines() {
			let trimmed = line.trim();
			if app_name.is_none()
				&& trimmed.starts_with('"')
				&& let Some(end) = trimmed[1..].find('"')
			{
				let candidate = &trimmed[1..=end];
				if !candidate.is_empty() {
					app_name = Some(candidate.to_string());
				}
			}
			if let Some(rest) = trimmed.strip_prefix("bundleID=") {
				let cleaned = rest.trim().trim_matches('"');
				if !cleaned.is_empty() && cleaned != "[ NULL ]" {
					bundle_id = Some(cleaned.to_string());
				}
			}
			if let Some(rest) = trimmed.strip_prefix("pid = ") {
				let num = rest.split_whitespace().next().unwrap_or("");
				if let Ok(parsed) = num.parse::<i32>()
					&& parsed > 0
				{
					pid = Some(parsed);
				}
			}
		}

		let pid = pid?;
		Some(AppIdentity {
			pid,
			app_name: app_name.unwrap_or_else(|| format!("pid:{pid}")),
			bundle_id,
		})
	}

	fn query_lsappinfo_by_app(app: &str) -> Option<AppIdentity> {
		let output = Command::new("/usr/bin/lsappinfo")
			.args(["info", "-only", "pid", "-only", "name", "-only", "bundleid", "-app", app])
			.output()
			.ok()?;
		if !output.status.success() {
			return None;
		}
		parse_lsappinfo(&String::from_utf8_lossy(&output.stdout))
	}

	fn query_lsappinfo_by_list(app: &str) -> Option<AppIdentity> {
		let output = Command::new("/usr/bin/lsappinfo")
			.arg("list")
			.output()
			.ok()?;
		if !output.status.success() {
			return None;
		}
		find_lsappinfo_list_match(&String::from_utf8_lossy(&output.stdout), app)
	}

	fn query_lsappinfo_by_pid(pid: i32) -> Option<AppIdentity> {
		let pid_arg = pid.to_string();
		let output = Command::new("/usr/bin/lsappinfo")
			.args(["info", "-only", "pid", "-only", "name", "-only", "bundleid", "-pid", &pid_arg])
			.output()
			.ok()?;
		if !output.status.success() {
			return None;
		}
		parse_lsappinfo(&String::from_utf8_lossy(&output.stdout))
	}

	fn resolve_target_app(app: Option<&str>) -> Result<(CfRef, AppIdentity), AxError> {
		if let Some(raw) = app.map(str::trim).filter(|s| !s.is_empty()) {
			if let Ok(pid) = raw.parse::<i32>()
				&& pid > 0
			{
				let id = query_lsappinfo_by_pid(pid).unwrap_or_else(|| AppIdentity {
					pid,
					app_name: format!("pid:{pid}"),
					bundle_id: None,
				});
				// SAFETY: creates an AXUIElement handle for `pid`.
				let elem = CfRef::take(unsafe { AXUIElementCreateApplication(pid) })
					.ok_or_else(|| AxError::AppNotFound(raw.to_string()))?;
				return Ok((elem, id));
			}

			let stripped = raw.strip_suffix(".app").unwrap_or(raw);
			let id = query_lsappinfo_by_app(raw)
				.or_else(|| {
					if stripped == raw {
						None
					} else {
						query_lsappinfo_by_app(stripped)
					}
				})
				.or_else(|| query_lsappinfo_by_list(raw))
				.ok_or_else(|| AxError::AppNotFound(raw.to_string()))?;
			// SAFETY: creates an AXUIElement handle for the resolved PID.
			let elem = CfRef::take(unsafe { AXUIElementCreateApplication(id.pid) })
				.ok_or_else(|| AxError::AppNotFound(raw.to_string()))?;
			return Ok((elem, id));
		}

		// No explicit target: resolve the frontmost focused application.
		// SAFETY: creates system-wide AX handle.
		let system = CfRef::take(unsafe { AXUIElementCreateSystemWide() })
			.ok_or_else(|| AxError::AppNotFound("system-wide AX unavailable".into()))?;
		let focused = ax_element_attr(&system, "AXFocusedApplication")
			.ok_or_else(|| AxError::AppNotFound("no frontmost application".into()))?;
		let pid = ax_pid(&focused)
			.ok_or_else(|| AxError::AppNotFound("frontmost application has no PID".into()))?;
		let id = query_lsappinfo_by_pid(pid).unwrap_or_else(|| {
			let title = ax_string(&focused, "AXTitle").unwrap_or_else(|| format!("pid:{pid}"));
			AppIdentity { pid, app_name: title, bundle_id: None }
		});
		Ok((focused, id))
	}

	fn collect_app_windows(app_elem: &CfRef) -> Vec<CfRef> {
		let mut out = ax_element_array(app_elem, "AXWindows");
		let mut push_unique = |cand: CfRef| {
			if !out.iter().any(|existing| existing.equals(&cand)) {
				out.push(cand);
			}
		};
		for attr in ["AXMainWindow", "AXFocusedWindow"] {
			if let Some(w) = ax_element_attr(app_elem, attr) {
				push_unique(w);
			}
		}
		if let Some(focused) = ax_element_attr(app_elem, "AXFocusedUIElement") {
			if let Some(w) = ax_element_attr(&focused, "AXWindow") {
				push_unique(w);
			} else if ax_string(&focused, "AXRole").as_deref() == Some("AXWindow") {
				push_unique(focused);
			}
		}
		for child in ax_element_array(app_elem, "AXChildren") {
			if ax_string(&child, "AXRole").as_deref() == Some("AXWindow") {
				push_unique(child);
			}
		}
		out
	}

	/// Collect bounded static-text summary from a dialog/sheet container so the
	/// safety gate can evaluate destructive prompts ("Delete Report 12?").
	fn collect_dialog_text(dialog: &CfRef) -> Option<String> {
		let mut parts: Vec<String> = Vec::new();
		let mut stack: Vec<CfRef> = vec![dialog.clone_ref()];
		let mut seen = 0usize;
		let mut total_chars = 0usize;
		while let Some(node) = stack.pop() {
			seen += 1;
			if seen > 120 || total_chars >= MAX_DIALOG_TEXT_CHARS {
				break;
			}
			let role = ax_string(&node, "AXRole").unwrap_or_default();
			let subrole = ax_string(&node, "AXSubrole").unwrap_or_default();
			if is_secure_field(&role, &subrole) {
				continue;
			}
			if role == "AXStaticText" {
				let text = ax_string(&node, "AXValue")
					.or_else(|| ax_string(&node, "AXTitle"))
					.or_else(|| ax_string(&node, "AXDescription"));
				if let Some(t) = text {
					let clean = sanitize_preview(&t, MAX_DIALOG_TEXT_CHARS);
					if !clean.is_empty() {
						total_chars += clean.chars().count() + 1;
						parts.push(clean);
					}
				}
			}
			let mut children = ax_element_array(&node, "AXChildren");
			children.reverse();
			stack.extend(children);
		}
		if parts.is_empty() {
			None
		} else {
			Some(sanitize_preview(&parts.join(" "), MAX_DIALOG_TEXT_CHARS))
		}
	}

	struct CachedElement {
		handle: CfRef,
		role:   String,
		label:  String,
		pid:    i32,
	}

	struct CachedSnapshot {
		snapshot_id: u32,
		app_name:    String,
		elements:    HashMap<u32, CachedElement>,
	}

	#[derive(Default)]
	struct SnapshotStore {
		snapshots: VecDeque<CachedSnapshot>,
	}

	impl SnapshotStore {
		fn insert(&mut self, snap: CachedSnapshot) {
			while self.snapshots.len() >= MAX_CACHED_SNAPSHOTS {
				self.snapshots.pop_front();
			}
			self.snapshots.push_back(snap);
		}

		fn get(
			&self,
			snapshot_id: u32,
			element_id: u32,
		) -> Option<(CfRef, String, String, i32, String)> {
			let snap = self
				.snapshots
				.iter()
				.find(|s| s.snapshot_id == snapshot_id)?;
			let entry = snap.elements.get(&element_id)?;
			Some((
				entry.handle.clone_ref(),
				entry.role.clone(),
				entry.label.clone(),
				entry.pid,
				snap.app_name.clone(),
			))
		}
	}

	static NEXT_SNAPSHOT_ID: AtomicU32 = AtomicU32::new(1);

	fn snapshot_store() -> &'static Mutex<SnapshotStore> {
		static STORE: OnceLock<Mutex<SnapshotStore>> = OnceLock::new();
		STORE.get_or_init(|| Mutex::new(SnapshotStore::default()))
	}

	fn non_empty_preview(raw: Option<String>, max_chars: usize) -> Option<String> {
		let text = raw?;
		let clean = sanitize_preview(&text, max_chars);
		if clean.is_empty() { None } else { Some(clean) }
	}

	fn describe_element(
		role: &str,
		title: Option<&str>,
		label: Option<&str>,
		placeholder: Option<&str>,
	) -> String {
		let name = title.or(label).or(placeholder).unwrap_or("").trim();
		if name.is_empty() {
			role.to_string()
		} else {
			format!("{role} \"{name}\"")
		}
	}

	/// Inspect actionable Accessibility elements of `app` (or the frontmost
	/// app).
	///
	/// Secure/password fields and their subtrees are never listed or read.
	///
	/// # Errors
	/// Returns [`AxError::AppNotFound`] if the target app cannot be resolved.
	pub fn inspect_elements(
		app: Option<&str>,
		limit: Option<u32>,
	) -> Result<AxSnapshotRecord, AxError> {
		let max_elements = clamp_element_limit(limit);
		let collect_cap = max_elements.saturating_mul(3);
		let (app_elem, identity) = resolve_target_app(app)?;
		let windows = collect_app_windows(&app_elem);

		struct RawCandidate {
			handle:      CfRef,
			role:        String,
			subrole:     Option<String>,
			title:       Option<String>,
			label:       Option<String>,
			placeholder: Option<String>,
			identifier:  Option<String>,
			value:       Option<String>,
			enabled:     bool,
			actionable:  bool,
			in_dialog:   bool,
			dialog_text: Option<String>,
			x:           f64,
			y:           f64,
			width:       f64,
			height:      f64,
		}

		struct WalkFrame {
			node:        CfRef,
			in_dialog:   bool,
			dialog_text: Option<String>,
		}

		let mut stack: Vec<WalkFrame> = windows
			.into_iter()
			.rev()
			.map(|w| WalkFrame { node: w, in_dialog: false, dialog_text: None })
			.collect();
		let mut candidates: Vec<RawCandidate> = Vec::new();
		let mut seen = 0usize;
		let mut truncated = false;

		while let Some(frame) = stack.pop() {
			seen += 1;
			if seen > MAX_DFS_NODES || candidates.len() >= collect_cap {
				truncated = true;
				break;
			}

			let role = ax_string(&frame.node, "AXRole").unwrap_or_default();
			let subrole = ax_string(&frame.node, "AXSubrole").unwrap_or_default();
			if is_secure_field(&role, &subrole) {
				// Privacy invariant: never inspect or descend into password/secure fields.
				continue;
			}

			let (in_dialog, dialog_text) = if is_dialog_container(&role, &subrole) {
				let text = frame
					.dialog_text
					.clone()
					.or_else(|| collect_dialog_text(&frame.node));
				(true, text)
			} else {
				(frame.in_dialog, frame.dialog_text.clone())
			};

			// Queue children in visual order (reverse onto LIFO stack).
			let children = ax_element_array(&frame.node, "AXChildren");
			for child in children.into_iter().rev() {
				stack.push(WalkFrame { node: child, in_dialog, dialog_text: dialog_text.clone() });
			}

			if role.is_empty() {
				continue;
			}

			let role_actionable = is_actionable_role(&role);
			let has_press_action = if !role_actionable && is_structural_container(&role) {
				false
			} else if role_actionable {
				true
			} else {
				ax_actions(&frame.node).iter().any(|a| a == "AXPress")
			};

			if is_structural_container(&role) && !has_press_action {
				continue;
			}

			let Some((x, y, width, height)) = ax_frame(&frame.node) else {
				continue;
			};

			let title = non_empty_preview(ax_string(&frame.node, "AXTitle"), MAX_VALUE_PREVIEW_CHARS);
			let label =
				non_empty_preview(ax_string(&frame.node, "AXDescription"), MAX_VALUE_PREVIEW_CHARS);
			let placeholder = non_empty_preview(
				ax_string(&frame.node, "AXPlaceholderValue"),
				MAX_VALUE_PREVIEW_CHARS,
			);
			let identifier =
				non_empty_preview(ax_string(&frame.node, "AXIdentifier"), MAX_VALUE_PREVIEW_CHARS);
			let value = non_empty_preview(ax_string(&frame.node, "AXValue"), MAX_VALUE_PREVIEW_CHARS);
			let enabled = ax_bool(&frame.node, "AXEnabled").unwrap_or(true);
			let actionable = role_actionable || has_press_action;

			// Skip unnamed non-actionable static noise.
			if !actionable && title.is_none() && label.is_none() && value.is_none() {
				continue;
			}

			candidates.push(RawCandidate {
				handle: frame.node,
				role,
				subrole: if subrole.is_empty() {
					None
				} else {
					Some(subrole)
				},
				title,
				label,
				placeholder,
				identifier,
				value,
				enabled,
				actionable,
				in_dialog,
				dialog_text,
				x,
				y,
				width,
				height,
			});
		}

		candidates.sort_by_key(|c| element_sort_key(c.actionable, c.enabled, c.x, c.y));
		if candidates.len() > max_elements {
			truncated = true;
			candidates.truncate(max_elements);
		}

		let snapshot_id = NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::SeqCst);
		let mut cached_map = HashMap::with_capacity(candidates.len());
		let mut elements = Vec::with_capacity(candidates.len());

		for (idx, cand) in candidates.into_iter().enumerate() {
			let id = u32::try_from(idx + 1).unwrap_or(u32::MAX);
			let desc = describe_element(
				&cand.role,
				cand.title.as_deref(),
				cand.label.as_deref(),
				cand.placeholder.as_deref(),
			);
			cached_map.insert(id, CachedElement {
				handle: cand.handle,
				role:   cand.role.clone(),
				label:  desc,
				pid:    identity.pid,
			});
			elements.push(AxElementRecord {
				id,
				role: cand.role,
				subrole: cand.subrole,
				title: cand.title,
				label: cand.label,
				placeholder: cand.placeholder,
				identifier: cand.identifier,
				value_preview: cand.value,
				enabled: cand.enabled,
				actionable: cand.actionable,
				in_dialog: cand.in_dialog,
				dialog_text: cand.dialog_text,
				x: cand.x,
				y: cand.y,
				width: cand.width,
				height: cand.height,
			});
		}

		if let Ok(mut guard) = snapshot_store().lock() {
			guard.insert(CachedSnapshot {
				snapshot_id,
				app_name: identity.app_name.clone(),
				elements: cached_map,
			});
		}

		Ok(AxSnapshotRecord {
			snapshot_id,
			app_name: identity.app_name,
			bundle_id: identity.bundle_id,
			pid: identity.pid,
			truncated,
			elements,
		})
	}

	fn lookup_and_verify(
		snapshot_id: u32,
		element_id: u32,
	) -> Result<(CfRef, AxActionRecord), AxError> {
		let looked_up = snapshot_store()
			.lock()
			.ok()
			.and_then(|guard| guard.get(snapshot_id, element_id));
		let Some((handle, expected_role, label, expected_pid, app_name)) = looked_up else {
			return Err(AxError::ElementStale(format!(
				"element #{element_id} in snapshot {snapshot_id} is unavailable; call \
				 inspect_elements first"
			)));
		};

		let live_pid = ax_pid(&handle);
		let live_role = ax_string(&handle, "AXRole").unwrap_or_default();
		let live_subrole = ax_string(&handle, "AXSubrole").unwrap_or_default();
		let live_enabled = ax_bool(&handle, "AXEnabled").unwrap_or(true);

		verify_live_element_state(
			expected_pid,
			&expected_role,
			live_pid,
			&live_role,
			&live_subrole,
			live_enabled,
		)?;

		Ok((handle, AxActionRecord {
			snapshot_id,
			element_id,
			role: expected_role,
			label,
			app_name,
			pid: expected_pid,
		}))
	}

	/// Press element `#element_id` in the background via `AXPress` without
	/// moving the cursor or stealing focus.
	///
	/// # Errors
	/// Returns [`AxError`] if stale, secure, disabled, or `AXPress` fails.
	pub fn ax_press(snapshot_id: u32, element_id: u32) -> Result<AxActionRecord, AxError> {
		let (handle, record) = lookup_and_verify(snapshot_id, element_id)?;
		if ax_perform(&handle, "AXPress") {
			return Ok(record);
		}
		let actions = ax_actions(&handle);
		for fallback in ["AXConfirm", "AXOpen"] {
			if actions.iter().any(|a| a == fallback) && ax_perform(&handle, fallback) {
				return Ok(record);
			}
		}
		Err(AxError::ActionFailed(format!(
			"element #{} ({}) did not accept AXPress",
			element_id, record.label
		)))
	}

	/// Focus element `#element_id` in the background via `AXFocused`.
	///
	/// # Errors
	/// Returns [`AxError`] if stale, secure, disabled, or `AXFocused` is
	/// unsettable.
	pub fn ax_focus(snapshot_id: u32, element_id: u32) -> Result<AxActionRecord, AxError> {
		let (handle, record) = lookup_and_verify(snapshot_id, element_id)?;
		if !ax_is_settable(&handle, "AXFocused") {
			return Err(AxError::ActionFailed(format!(
				"element #{} ({}) does not allow AXFocused",
				element_id, record.label
			)));
		}
		if !ax_set_bool_true(&handle, "AXFocused") {
			return Err(AxError::ActionFailed(format!(
				"failed to focus element #{} ({})",
				element_id, record.label
			)));
		}
		Ok(record)
	}

	/// Set or append text into element `#element_id` in the background via
	/// `AXValue` without moving the cursor or stealing focus.
	///
	/// # Errors
	/// Returns [`AxError`] if stale, secure, disabled, or `AXValue` is
	/// unsettable.
	pub fn ax_type(
		snapshot_id: u32,
		element_id: u32,
		text: &str,
		replace: bool,
	) -> Result<AxActionRecord, AxError> {
		let (handle, record) = lookup_and_verify(snapshot_id, element_id)?;
		if !ax_is_settable(&handle, "AXValue") {
			return Err(AxError::ActionFailed(format!(
				"element #{} ({}) does not allow setting AXValue; use drive mode click+type if needed",
				element_id, record.label
			)));
		}
		if ax_is_settable(&handle, "AXFocused") {
			let _ = ax_set_bool_true(&handle, "AXFocused");
		}
		let final_text = if replace {
			text.to_string()
		} else {
			let existing = ax_string(&handle, "AXValue").unwrap_or_default();
			format!("{existing}{text}")
		};
		if !ax_set_string(&handle, "AXValue", &final_text) {
			return Err(AxError::ActionFailed(format!(
				"failed to write AXValue on element #{} ({})",
				element_id, record.label
			)));
		}
		Ok(record)
	}
}

#[cfg(test)]
mod tests {
	use super::{
		AppIdentity, AxError, MAX_ELEMENT_LIMIT, clamp_element_limit, element_sort_key,
		find_lsappinfo_list_match, is_actionable_role, is_dialog_container, is_secure_field,
		sanitize_preview, verify_live_element_state,
	};

	#[test]
	fn detects_secure_fields_case_insensitively() {
		assert!(is_secure_field("AXSecureTextField", ""));
		assert!(is_secure_field("AXTextField", "AXSecureTextField"));
		assert!(is_secure_field("AXTextField", "axsecuretextfield"));
		assert!(!is_secure_field("AXTextField", ""));
		assert!(!is_secure_field("AXSearchField", "AXSearchField"));
	}

	#[test]
	fn verify_live_element_blocks_secure_stale_and_disabled() {
		assert_eq!(
			verify_live_element_state(100, "AXTextField", Some(100), "AXTextField", "", true),
			Ok(())
		);
		assert_eq!(
			verify_live_element_state(
				100,
				"AXTextField",
				Some(100),
				"AXTextField",
				"AXSecureTextField",
				true
			),
			Err(AxError::SecureFieldBlocked)
		);
		assert!(matches!(
			verify_live_element_state(100, "AXButton", Some(200), "AXButton", "", true),
			Err(AxError::ElementStale(_))
		));
		assert!(matches!(
			verify_live_element_state(100, "AXButton", Some(100), "AXStaticText", "", true),
			Err(AxError::ElementStale(_))
		));
		assert!(matches!(
			verify_live_element_state(100, "AXButton", Some(100), "AXButton", "", false),
			Err(AxError::ElementDisabled(_))
		));
	}

	#[test]
	fn sorts_enabled_actionable_elements_first_and_visual_order() {
		let k_btn_top = element_sort_key(true, true, 50.0, 20.0);
		let k_btn_right = element_sort_key(true, true, 120.0, 21.0);
		let k_btn_below = element_sort_key(true, true, 10.0, 80.0);
		let k_static = element_sort_key(false, true, 0.0, 0.0);
		let k_disabled = element_sort_key(true, false, 0.0, 0.0);
		assert!(k_btn_top < k_btn_right);
		assert!(k_btn_right < k_btn_below);
		assert!(k_btn_below < k_static);
		assert!(k_static < k_disabled);
	}

	#[test]
	fn clamps_limits_and_sanitizes_previews() {
		assert_eq!(clamp_element_limit(None), 80);
		assert_eq!(clamp_element_limit(Some(0)), 1);
		assert_eq!(clamp_element_limit(Some(500)), MAX_ELEMENT_LIMIT);
		assert_eq!(sanitize_preview("  hello\n\tworld  ", 20), "hello  world");
		assert_eq!(sanitize_preview("abcdefghij", 5), "abcd…");
		assert!(is_actionable_role("AXButton"));
		assert!(is_actionable_role("AXSearchField"));
		assert!(is_dialog_container("AXSheet", ""));
		assert!(is_dialog_container("AXWindow", "AXSystemDialog"));
	}

	#[test]
	fn matches_localized_lsappinfo_entries_by_bundle_name_and_prefers_foreground() {
		let sample = r#"
 1) "Calculator Helper" ASN:0x0-0x1001:
    bundleID="com.apple.calculator.helper"
    bundle path="/System/Applications/Calculator.app/Contents/XPCServices/Calculator.xpc"
    executable path="/System/Applications/Calculator.app/Contents/MacOS/Calculator"
    pid = 1001 type="BackgroundOnly" flavor=3
 2) "계산기" ASN:0x0-0x143143:
    bundleID="com.apple.calculator"
    bundle path="/System/Applications/Calculator.app"
    executable path="/System/Applications/Calculator.app/Contents/MacOS/Calculator"
    pid = 94685 token=[sess=100021 pid=94685] type="Foreground" flavor=3
 3) "텍스트 편집기" ASN:0x0-0x144144:
    bundleID="com.apple.TextEdit"
    bundle path="/System/Applications/TextEdit.app"
    executable path="/System/Applications/TextEdit.app/Contents/MacOS/TextEdit"
    pid = 95342 token=[sess=100021 pid=95342] type="Foreground" flavor=3
"#;
		let expected_calc = AppIdentity {
			pid:       94685,
			app_name:  "계산기".into(),
			bundle_id: Some("com.apple.calculator".into()),
		};
		assert_eq!(find_lsappinfo_list_match(sample, "Calculator"), Some(expected_calc.clone()));
		assert_eq!(find_lsappinfo_list_match(sample, "calculator.app"), Some(expected_calc.clone()));
		assert_eq!(find_lsappinfo_list_match(sample, "계산기"), Some(expected_calc.clone()));
		assert_eq!(find_lsappinfo_list_match(sample, "com.apple.calculator"), Some(expected_calc));
		assert_eq!(
			find_lsappinfo_list_match(sample, "TextEdit"),
			Some(AppIdentity {
				pid:       95342,
				app_name:  "텍스트 편집기".into(),
				bundle_id: Some("com.apple.TextEdit".into()),
			})
		);
		assert_eq!(find_lsappinfo_list_match(sample, "NonExistentApp"), None);
	}
}
