//! macOS Accessibility (AX) element inspection and background element actions.
//!
//! Enables Freefall-inspired Background mode inside SKC's native `computer`
//! controller:
//! - Inspects one target app (specified by name/bundle id/PID, or the frontmost
//!   app) and assigns `#1..#N` IDs to actionable elements.
//! - Excludes and blocks password/secure fields (`AXSecureTextField`) from both
//!   inspection and mutation; secure field values are never read.
//! - Re-verifies live element identity (PID, role, secure state, enabled state)
//!   and the commit token before executing `ax_press`, `ax_type`, or `ax_focus`
//!   via Accessibility without moving the user's real cursor or stealing window
//!   focus.
//! - Issues stable structural refs (`r1_…`, see [`ax_ref`]), resolves refs,
//!   replay selectors, and logical-point hit-tests freshly, and keeps a bounded
//!   per-PID snapshot history for diffs ([`ax_diff`]).
//! - Applies the app exclusion policy before any AX read or mutation of an app;
//!   unverifiable identities are denied.

use std::{collections::VecDeque, fmt};

#[path = "ax_diff.rs"]
pub mod ax_diff;
#[path = "ax_ref.rs"]
pub mod ax_ref;

pub use ax_diff::{AxDiff, AxDiffChange};
pub use ax_ref::AxSelector;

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
	/// Stable structural ref (`r1_…`); `None` when the app has no bundle id
	/// or executable path, or the element is outside any window.
	pub reference:     Option<String>,
	/// Canonical selector JSON backing `reference` (replay input).
	pub selector:      Option<String>,
	/// Commit token (selector + role + subrole + name/dialog hashes).
	pub token:         String,
	/// `CGWindowID` of the containing on-screen window, when matched.
	pub window_id:     Option<u32>,
	/// Hit-test landed on a window/app-level surface only (no element
	/// context); see [`classify_hit_test`].
	pub surface_only:  bool,
}

/// Complete snapshot returned by [`inspect_elements`] / [`resolve_target`].
#[derive(Debug, Clone, PartialEq)]
pub struct AxSnapshotRecord {
	pub snapshot_id:   u32,
	pub app_name:      String,
	pub bundle_id:     Option<String>,
	pub pid:           i32,
	/// Bundle id, `exe:<path>`, or `pid:<pid>` (see [`ax_ref::app_id_for`]).
	pub app_id:        String,
	/// Sanitized titles of the app's inspected windows (for `wait_for`
	/// window conditions). Empty for one-element resolve snapshots.
	pub window_titles: Vec<String>,
	pub truncated:     bool,
	pub elements:      Vec<AxElementRecord>,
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
	/// Selector/ref matched more than one live element or window.
	ElementAmbiguous(String),
	/// Live target no longer matches the verified name/token.
	TargetMismatch(String),
	/// Hit-test could not produce context; reason is
	/// `timeout | no_response | ax_error` (content-free).
	TargetUnverifiable(&'static str),
	/// Target app is excluded by policy or its identity is unverifiable.
	/// Carries no app identity so sensitive names never reach output.
	AppExcluded,
	/// Post-action readback showed the target state did not reflect the action
	/// (e.g. silent `AXValue` drop, duplicated input, unchanged checkbox, or
	/// element did not acquire focus).
	VerifyFailed(String),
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
			Self::ElementAmbiguous(_) => "COMPUTER_ELEMENT_AMBIGUOUS",
			Self::TargetMismatch(_) => "COMPUTER_TARGET_MISMATCH",
			Self::TargetUnverifiable(_) => "COMPUTER_TARGET_UNVERIFIABLE",
			Self::AppExcluded => "COMPUTER_APP_EXCLUDED",
			Self::VerifyFailed(_) => "COMPUTER_VERIFY_FAILED",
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
			Self::ElementAmbiguous(msg) => write!(f, "accessibility target is ambiguous: {msg}"),
			Self::TargetMismatch(msg) => write!(f, "accessibility target changed: {msg}"),
			Self::TargetUnverifiable(reason) => {
				write!(f, "click target could not be verified ({reason}); no input was sent")
			},
			Self::AppExcluded => {
				write!(f, "target application is excluded from computer control by privacy policy")
			},
			Self::VerifyFailed(msg) => write!(f, "post-action verification failed: {msg}"),
		}
	}
}

impl std::error::Error for AxError {}

/// AX hit-test / resolve messaging timeout (K3: 500 ms, one retry).
pub const AX_HIT_TIMEOUT_MS: u64 = 500;
/// `kAXErrorCannotComplete`: messaging failure / unresponsive target.
pub const K_AX_ERROR_CANNOT_COMPLETE: i32 = -25204;
/// `kAXErrorNotImplemented`: definite "no AX here" answer.
pub const K_AX_ERROR_NOT_IMPLEMENTED: i32 = -25208;

/// Classification of one hit-test attempt (stage-03 P2 + stage-05 sentence 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HitClass {
	/// Element below window level (actionable or not): element context.
	Element,
	/// Window/app-level only, or `kAXErrorNotImplemented` in time.
	Surface,
	/// No usable answer; click must not be sent.
	Unverifiable(&'static str),
}

/// Classify a hit-test result. `hit_role` is the hit element's role when the
/// call succeeded. Even a successful reply must arrive before the deadline.
#[must_use]
pub fn classify_hit_test(err: i32, elapsed_ms: u64, hit_role: Option<&str>) -> HitClass {
	if elapsed_ms >= AX_HIT_TIMEOUT_MS {
		return HitClass::Unverifiable("timeout");
	}
	if err == 0 {
		return match hit_role {
			Some("AXWindow" | "AXApplication") => HitClass::Surface,
			Some(r) if !r.is_empty() => HitClass::Element,
			_ => HitClass::Unverifiable("ax_error"),
		};
	}
	if err == K_AX_ERROR_NOT_IMPLEMENTED {
		HitClass::Surface
	} else if err == K_AX_ERROR_CANNOT_COMPLETE {
		HitClass::Unverifiable("no_response")
	} else {
		HitClass::Unverifiable("ax_error")
	}
}

/// On-screen window facts from `CGWindowListCopyWindowInfo` (logical points,
/// global top-left origin), front-to-back order.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CgWindowInfo {
	pub id:     u32,
	pub pid:    i32,
	pub alpha:  f64,
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
}

/// Visible window candidate with optional title used for `"window"` capture
/// selection (`title_contains` filtering).
#[derive(Debug, Clone, PartialEq)]
pub struct WindowCandidate {
	pub pid:       i32,
	pub window_id: u32,
	pub x:         f64,
	pub y:         f64,
	pub width:     f64,
	pub height:    f64,
	pub title:     Option<String>,
}

fn normalize_window_title(raw: &str) -> String {
	raw.split_whitespace()
		.collect::<Vec<_>>()
		.join(" ")
		.to_lowercase()
}

/// Select a single window from `windows`, optionally filtering by
/// case-insensitive whitespace-normalized substring `title_contains`.
///
/// # Errors
/// Returns `COMPUTER_CAPTURE_TARGET_NOT_FOUND` when zero windows match, or
/// `COMPUTER_WINDOW_AMBIGUOUS` when more than one window matches.
pub fn select_window_candidate<'a>(
	windows: &'a [WindowCandidate],
	title_contains: Option<&str>,
) -> Result<&'a WindowCandidate, (&'static str, &'static str)> {
	if windows.is_empty() {
		return Err(("COMPUTER_CAPTURE_TARGET_NOT_FOUND", "no visible window for target app"));
	}
	let query = title_contains
		.map(normalize_window_title)
		.filter(|q| !q.is_empty());
	let filtered: Vec<&WindowCandidate> = match query.as_deref() {
		Some(needle) => windows
			.iter()
			.filter(|w| {
				w.title
					.as_deref()
					.is_some_and(|t| normalize_window_title(t).contains(needle))
			})
			.collect(),
		None => windows.iter().collect(),
	};
	match filtered.as_slice() {
		[] => Err(("COMPUTER_CAPTURE_TARGET_NOT_FOUND", "no visible window matched title_contains")),
		[only] => Ok(*only),
		_ => Err((
			"COMPUTER_WINDOW_AMBIGUOUS",
			if query.is_some() {
				"multiple visible windows matched title_contains"
			} else {
				"multiple visible windows match target app"
			},
		)),
	}
}

/// Topmost visible window containing logical point `(x, y)`.
#[must_use]
pub fn topmost_window_at(windows: &[CgWindowInfo], x: f64, y: f64) -> Option<&CgWindowInfo> {
	windows
		.iter()
		.find(|w| w.alpha > 0.0 && x >= w.x && y >= w.y && x < w.x + w.width && y < w.y + w.height)
}

/// `CGWindowID` of the window owned by `pid` whose bounds match `frame`
/// within one point.
#[must_use]
pub fn match_window_id(
	windows: &[CgWindowInfo],
	pid: i32,
	(x, y, width, height): (f64, f64, f64, f64),
) -> Option<u32> {
	windows
		.iter()
		.find(|w| {
			w.pid == pid
				&& (w.x - x).abs() <= 1.0
				&& (w.y - y).abs() <= 1.0
				&& (w.width - width).abs() <= 1.0
				&& (w.height - height).abs() <= 1.0
		})
		.map(|w| w.id)
}

/// Resolved app identity used for refs, history, and exclusion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppMeta {
	pub pid:       i32,
	pub app_name:  String,
	pub bundle_id: Option<String>,
	pub exe_path:  Option<String>,
	pub app_id:    String,
}

impl AppMeta {
	/// # Errors
	/// [`AxError::AppExcluded`] when the policy denies this app.
	pub fn check_excluded(&self, excluded: &[String]) -> Result<(), AxError> {
		ax_ref::check_app_exclusion(self.bundle_id.as_deref(), self.exe_path.as_deref(), excluded)
	}
}

/// Apps kept in AX history (least recently inspected evicted first).
pub const MAX_HISTORY_APPS: usize = 8;
/// Snapshots kept per app, separately for inspections and fresh resolves.
pub const MAX_SNAPSHOTS_PER_APP: usize = 4;

/// One cached element: public record plus verification fields and handle.
#[derive(Debug, Clone)]
pub struct StoredElement<H> {
	pub record:            AxElementRecord,
	pub handle:            H,
	pub selector:          Option<AxSelector>,
	pub name_hash:         String,
	pub window_title_hash: Option<String>,
}

/// One cached snapshot.
#[derive(Debug, Clone)]
pub struct StoredSnapshot<H> {
	pub snapshot_id:   u32,
	pub truncated:     bool,
	pub window_titles: Vec<String>,
	pub elements:      Vec<StoredElement<H>>,
}

#[derive(Debug)]
struct AppHistory<H> {
	meta:      AppMeta,
	inspected: VecDeque<StoredSnapshot<H>>,
	resolved:  VecDeque<StoredSnapshot<H>>,
}

impl<H> AppHistory<H> {
	fn all(&self) -> impl Iterator<Item = &StoredSnapshot<H>> {
		self.inspected.iter().chain(self.resolved.iter())
	}
}

/// Bounded per-PID AX history (`MAX_HISTORY_APPS` × `MAX_SNAPSHOTS_PER_APP`
/// inspections + as many fresh resolves). Generic over the native handle so
/// eviction and lookup are unit-tested without live AX.
#[derive(Debug)]
pub struct AxHistory<H> {
	apps: VecDeque<AppHistory<H>>,
}

impl<H> Default for AxHistory<H> {
	fn default() -> Self {
		Self { apps: VecDeque::new() }
	}
}

impl<H: Clone> AxHistory<H> {
	/// Insert a snapshot for `meta.pid`; a changed `app_id` (PID reuse) drops
	/// that PID's older snapshots.
	pub fn insert(&mut self, meta: AppMeta, snap: StoredSnapshot<H>, resolved: bool) {
		let mut app = match self.apps.iter().position(|a| a.meta.pid == meta.pid) {
			Some(idx) => self.apps.remove(idx).expect("index from position"),
			None => AppHistory {
				meta:      meta.clone(),
				inspected: VecDeque::new(),
				resolved:  VecDeque::new(),
			},
		};
		if app.meta.app_id != meta.app_id {
			app.inspected.clear();
			app.resolved.clear();
		}
		app.meta = meta;
		let ring = if resolved {
			&mut app.resolved
		} else {
			&mut app.inspected
		};
		while ring.len() >= MAX_SNAPSHOTS_PER_APP {
			ring.pop_front();
		}
		ring.push_back(snap);
		while self.apps.len() >= MAX_HISTORY_APPS {
			self.apps.pop_front();
		}
		self.apps.push_back(app);
	}

	/// Forget everything about `pid` (app exited or became excluded).
	pub fn remove_pid(&mut self, pid: i32) {
		self.apps.retain(|a| a.meta.pid != pid);
	}

	/// Element `element_id` of snapshot `snapshot_id`.
	#[must_use]
	pub fn element(&self, snapshot_id: u32, element_id: u32) -> Option<(AppMeta, StoredElement<H>)> {
		self.apps.iter().find_map(|app| {
			let snap = app.all().find(|s| s.snapshot_id == snapshot_id)?;
			let el = snap.elements.iter().find(|e| e.record.id == element_id)?;
			Some((app.meta.clone(), el.clone()))
		})
	}

	/// Cached element carrying `reference`, most recent app first. Within an
	/// app the newest inspection holding the ref is the baseline; fresh-resolve
	/// snapshots are consulted only when no inspection carries it, so a
	/// transient resolve never shadows the inspected expectation.
	///
	/// # Errors
	/// [`AxError::AppExcluded`] takes precedence and evicts the app.
	/// [`AxError::ElementAmbiguous`] when the selected snapshot holds the ref
	/// more than once (checked before any live name/title narrowing).
	pub fn element_by_ref(
		&mut self,
		reference: &str,
		excluded: &[String],
	) -> Result<Option<(AppMeta, StoredElement<H>)>, AxError> {
		fn has_ref<H>(e: &StoredElement<H>, reference: &str) -> bool {
			e.record.reference.as_deref() == Some(reference)
		}
		fn newest<'a, H>(
			ring: &'a VecDeque<StoredSnapshot<H>>,
			reference: &str,
		) -> Option<&'a StoredSnapshot<H>> {
			ring
				.iter()
				.filter(|s| s.elements.iter().any(|e| has_ref(e, reference)))
				.max_by_key(|s| s.snapshot_id)
		}
		for app in self.apps.iter().rev() {
			let Some(snap) =
				newest(&app.inspected, reference).or_else(|| newest(&app.resolved, reference))
			else {
				continue;
			};
			if let Err(error) = app.meta.check_excluded(excluded) {
				self.remove_pid(app.meta.pid);
				return Err(error);
			}
			let mut hits = snap.elements.iter().filter(|e| has_ref(e, reference));
			let Some(first) = hits.next() else { continue };
			if hits.next().is_some() {
				return Err(AxError::ElementAmbiguous(format!(
					"ref {reference} matches multiple elements in snapshot {}",
					snap.snapshot_id
				)));
			}
			return Ok(Some((app.meta.clone(), first.clone())));
		}
		Ok(None)
	}

	/// Inspected snapshot `snapshot_id` (resolve snapshots excluded).
	#[must_use]
	pub fn inspected(&self, snapshot_id: u32) -> Option<(AppMeta, StoredSnapshot<H>)> {
		self.apps.iter().find_map(|app| {
			let snap = app
				.inspected
				.iter()
				.find(|s| s.snapshot_id == snapshot_id)?;
			Some((app.meta.clone(), snap.clone()))
		})
	}

	/// Newest inspected snapshot of `pid` older than `before`.
	#[must_use]
	pub fn previous_inspected(&self, pid: i32, before: u32) -> Option<u32> {
		let app = self.apps.iter().find(|a| a.meta.pid == pid)?;
		app.inspected
			.iter()
			.map(|s| s.snapshot_id)
			.filter(|id| *id < before)
			.max()
	}
}

/// PID of the `lsappinfo list` entry whose executable path equals `path`.
#[must_use]
pub fn find_lsappinfo_pid_by_exec_path(stdout: &str, path: &str) -> Option<i32> {
	let mut exec_match = false;
	for line in stdout.lines() {
		let trimmed = line.trim();
		if trimmed
			.split_once(") ")
			.is_some_and(|(idx, _)| !idx.is_empty() && idx.bytes().all(|b| b.is_ascii_digit()))
		{
			exec_match = false;
		} else if let Some(rest) = trimmed.strip_prefix("executable path=") {
			let candidate = rest.trim().trim_matches('"');
			exec_match = candidate == path
				|| std::fs::canonicalize(candidate).ok().is_some_and(|canon| {
					canon == std::path::Path::new(path)
						|| std::fs::canonicalize(path)
							.ok()
							.is_some_and(|target| canon == target)
				});
		} else if exec_match
			&& let Some(rest) = trimmed.strip_prefix("pid = ")
			&& let Some(pid) = rest
				.split_whitespace()
				.next()
				.and_then(|n| n.parse::<i32>().ok())
			&& pid > 0
		{
			return Some(pid);
		}
	}
	None
}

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

/// Verify that a post-write `AXValue` readback reflects an `ax_type` write.
///
/// Never echoes raw typed text in error diagnostics so secrets/PII stay out of
/// logs. Write-only controls (`before` and `after` both `None`) pass without
/// false negatives.
///
/// # Errors
/// Returns a concise diagnostic string when the field remained unchanged,
/// duplicated the typed text, became unreadable, or diverged from the expected
/// value.
pub fn verify_ax_type_value(
	before: Option<&str>,
	typed: &str,
	replace: bool,
	after: Option<&str>,
) -> Result<(), String> {
	fn normalize_line_endings(s: &str) -> String {
		s.replace("\r\n", "\n").replace('\r', "\n")
	}

	let before_norm = before.map(normalize_line_endings);
	let typed_norm = normalize_line_endings(typed);
	let expected = if replace {
		typed_norm.clone()
	} else {
		format!("{}{typed_norm}", before_norm.as_deref().unwrap_or(""))
	};

	let Some(actual) = after else {
		if before.is_none() || expected.is_empty() {
			return Ok(());
		}
		return Err("AXValue became unreadable after write".into());
	};

	let actual_norm = normalize_line_endings(actual);
	if actual_norm == expected {
		return Ok(());
	}
	if replace && !expected.is_empty() && actual_norm.trim() == expected.trim() {
		return Ok(());
	}
	if !replace && !typed_norm.is_empty() {
		let doubled = format!("{typed_norm}{typed_norm}");
		let before_ended_with_typed = before_norm
			.as_deref()
			.is_some_and(|b| b.ends_with(&typed_norm));
		if before_norm.as_deref() != Some(actual_norm.as_str())
			&& actual_norm.ends_with(&typed_norm)
			&& (before_ended_with_typed || !actual_norm.ends_with(&doubled))
		{
			return Ok(());
		}
	}

	let doubled = format!("{typed_norm}{typed_norm}");
	if !typed_norm.is_empty() && actual_norm.contains(&doubled) && !expected.contains(&doubled) {
		return Err(format!(
			"typed text appeared duplicated in AXValue (expected {} chars, got {} chars)",
			expected.chars().count(),
			actual_norm.chars().count()
		));
	}
	if before_norm.as_deref() == Some(actual_norm.as_str()) && expected != actual_norm {
		return Err(
			"AXValue was unchanged after write (target may ignore AXValue or be occluded; use drive \
			 mode click+type)"
				.into(),
		);
	}
	Err(format!(
		"AXValue did not match expected text after write (expected {} chars, got {} chars)",
		expected.chars().count(),
		actual_norm.chars().count()
	))
}

#[cfg(target_os = "macos")]
pub use mac::{
	all_visible_windows, app_identity, ax_focus, ax_press, ax_type, clear_snapshot_history,
	diff_snapshots, focused_element, inspect_elements, previous_snapshot, resolve_target,
	running_pids_matching_exclusions, set_window_frame, visible_window_candidates_for_pid,
	visible_windows_for_pid, window_bounds_by_id,
};

#[cfg(target_os = "macos")]
mod mac {
	use std::{
		ffi::{c_char, c_void},
		process::Command,
		rc::Rc,
		sync::{
			Mutex, OnceLock, PoisonError,
			atomic::{AtomicU32, Ordering},
		},
		time::{Duration, Instant},
	};

	use super::{
		AX_HIT_TIMEOUT_MS, AppIdentity, AppMeta, AxActionRecord, AxDiff, AxElementRecord, AxError,
		AxHistory, AxSelector, AxSnapshotRecord, CgWindowInfo, HitClass, MAX_DFS_NODES,
		MAX_DIALOG_TEXT_CHARS, MAX_VALUE_PREVIEW_CHARS, StoredElement, StoredSnapshot,
		ax_diff::diff_elements,
		ax_ref::{
			AxNode, AxStep, AxWindowKey, ChildFacts, ResolveExpect, SELECTOR_VERSION, app_id_for,
			app_id_issues_refs, child_steps, element_token, fallback_identity, is_selector_json,
			name_hash, resolve_selector, surface_identity, window_key, window_title_hash,
		},
		clamp_element_limit, classify_hit_test, element_sort_key, find_lsappinfo_list_match,
		find_lsappinfo_pid_by_exec_path, is_actionable_role, is_dialog_container, is_secure_field,
		is_structural_container, match_window_id, sanitize_preview, topmost_window_at,
		verify_ax_type_value, verify_live_element_state,
	};

	const VERIFY_SETTLE_DELAY: Duration = Duration::from_millis(35);

	const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
	const K_AX_ERROR_SUCCESS: i32 = 0;
	const K_AX_VALUE_TYPE_CG_POINT: u32 = 1;
	const K_AX_VALUE_TYPE_CG_SIZE: u32 = 2;
	const K_CF_NUMBER_SINT64: isize = 4;
	const K_CF_NUMBER_FLOAT64: isize = 6;
	const K_CG_WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1;
	const K_CG_NULL_WINDOW_ID: u32 = 0;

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

	#[repr(C)]
	#[derive(Clone, Copy, Default)]
	struct CgRect {
		origin: CgPoint,
		size:   CgSize,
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
		fn CFDictionaryGetTypeID() -> u64;
		fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
		fn CFNumberGetTypeID() -> u64;
		fn CFNumberGetValue(number: *const c_void, the_type: isize, value_ptr: *mut c_void) -> u8;
	}

	#[link(name = "CoreGraphics", kind = "framework")]
	unsafe extern "C" {
		static kCGWindowNumber: *const c_void;
		static kCGWindowOwnerPID: *const c_void;
		static kCGWindowAlpha: *const c_void;
		static kCGWindowBounds: *const c_void;
		static kCGWindowName: *const c_void;
		fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> *const c_void;
		fn CGRectMakeWithDictionaryRepresentation(dict: *const c_void, rect: *mut CgRect) -> bool;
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
		fn AXUIElementCopyElementAtPosition(
			application: *const c_void,
			x: f32,
			y: f32,
			element: *mut *const c_void,
		) -> i32;
		fn AXUIElementSetMessagingTimeout(element: *const c_void, timeout_seconds: f32) -> i32;
		fn AXValueGetTypeID() -> u64;
		fn AXValueCreate(the_type: u32, value_ptr: *const c_void) -> *const c_void;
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

	impl Clone for CfRef {
		fn clone(&self) -> Self {
			self.clone_ref()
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

	const PROC_PATH_MAX: usize = 4096;

	fn exe_path(pid: i32) -> Option<String> {
		let mut buf = vec![0u8; PROC_PATH_MAX];
		// SAFETY: `buf` is valid for writes of its full length.
		let len = unsafe {
			libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), u32::try_from(buf.len()).ok()?)
		};
		buf.truncate(usize::try_from(len).ok().filter(|l| *l > 0)?);
		String::from_utf8(buf).ok()
	}

	fn pid_alive(pid: i32) -> bool {
		// SAFETY: signal 0 only probes process existence/permission.
		let rc = unsafe { libc::kill(pid, 0) };
		rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
	}

	fn meta_for_identity(id: AppIdentity) -> AppMeta {
		let exe = exe_path(id.pid);
		AppMeta {
			app_id:    app_id_for(id.bundle_id.as_deref(), exe.as_deref(), id.pid),
			pid:       id.pid,
			app_name:  id.app_name,
			bundle_id: id.bundle_id,
			exe_path:  exe,
		}
	}

	/// Identity of `pid` from `LaunchServices` + `proc_pidpath` (no AX reads).
	fn identify_pid(pid: i32) -> AppMeta {
		let id = query_lsappinfo_by_pid(pid).unwrap_or_else(|| AppIdentity {
			pid,
			app_name: exe_path(pid)
				.as_deref()
				.and_then(|p| p.rsplit('/').next())
				.map_or_else(|| format!("pid:{pid}"), str::to_string),
			bundle_id: None,
		});
		meta_for_identity(id)
	}

	/// Resolve the target app's identity without reading any of its AX
	/// attributes, so exclusion is decided first.
	fn identify(app: Option<&str>) -> Result<AppMeta, AxError> {
		if let Some(raw) = app.map(str::trim).filter(|s| !s.is_empty()) {
			if let Ok(pid) = raw.parse::<i32>()
				&& pid > 0
			{
				if !pid_alive(pid) {
					return Err(AxError::AppNotFound(raw.to_string()));
				}
				return Ok(identify_pid(pid));
			}
			if raw.starts_with("exe:") {
				return identify_app_id(raw);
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
			return Ok(meta_for_identity(id));
		}

		// No explicit target: the frontmost application. Only the system-wide
		// element is queried; the app itself is not read before exclusion.
		// SAFETY: creates system-wide AX handle.
		let system = CfRef::take(unsafe { AXUIElementCreateSystemWide() })
			.ok_or_else(|| AxError::AppNotFound("system-wide AX unavailable".into()))?;
		let focused = ax_element_attr(&system, "AXFocusedApplication")
			.ok_or_else(|| AxError::AppNotFound("no frontmost application".into()))?;
		let pid = ax_pid(&focused)
			.ok_or_else(|| AxError::AppNotFound("frontmost application has no PID".into()))?;
		Ok(identify_pid(pid))
	}

	/// Running app for a selector `app` id (bundle id or `exe:<path>`).
	fn identify_app_id(app_id: &str) -> Result<AppMeta, AxError> {
		let not_running = || AxError::AppNotFound("selector application is not running".into());
		let meta = if let Some(path) = app_id.strip_prefix("exe:") {
			let output = Command::new("/usr/bin/lsappinfo")
				.arg("list")
				.output()
				.map_err(|_| not_running())?;
			let pid = find_lsappinfo_pid_by_exec_path(&String::from_utf8_lossy(&output.stdout), path)
				.ok_or_else(not_running)?;
			identify_pid(pid)
		} else {
			let id = query_lsappinfo_by_app(app_id)
				.or_else(|| query_lsappinfo_by_list(app_id))
				.ok_or_else(not_running)?;
			identify_pid(id.pid)
		};
		if meta.app_id.eq_ignore_ascii_case(app_id) {
			Ok(meta)
		} else {
			Err(not_running())
		}
	}

	/// Apply the exclusion policy; denial also purges that PID's history so
	/// stale refs/snapshots cannot bypass a policy change.
	fn guard(meta: &AppMeta, excluded: &[String]) -> Result<(), AxError> {
		meta.check_excluded(excluded).inspect_err(|_| {
			with_store(|s| s.remove_pid(meta.pid));
		})
	}

	/// Resolve `app` (name, bundle id, PID, or frontmost) to `(pid, app_id)`
	/// after applying the exclusion policy. Performs no AX reads of the app.
	///
	/// # Errors
	/// [`AxError::AppNotFound`] or [`AxError::AppExcluded`].
	pub fn app_identity(app: Option<&str>, excluded: &[String]) -> Result<(i32, String), AxError> {
		let meta = identify(app)?;
		guard(&meta, excluded)?;
		Ok((meta.pid, meta.app_id))
	}

	fn set_timeout(elem: &CfRef) {
		#[allow(clippy::cast_precision_loss, reason = "500 ms fits f32 exactly")]
		let secs = AX_HIT_TIMEOUT_MS as f32 / 1000.0;
		// SAFETY: valid AXUIElement; local (non-IPC) setter.
		let _ = unsafe { AXUIElementSetMessagingTimeout(elem.as_ptr(), secs) };
	}

	fn app_element(pid: i32) -> Result<CfRef, AxError> {
		// SAFETY: creates an AXUIElement handle for `pid`.
		let elem = CfRef::take(unsafe { AXUIElementCreateApplication(pid) })
			.ok_or_else(|| AxError::AppNotFound(format!("pid:{pid}")))?;
		set_timeout(&elem);
		Ok(elem)
	}

	unsafe fn cf_dict_number<T: Default>(
		dict: *const c_void,
		key: *const c_void,
		ty: isize,
	) -> Option<T> {
		// SAFETY: caller passes a valid CFDictionary and CFString key.
		unsafe {
			let val = CFDictionaryGetValue(dict, key);
			if val.is_null() || CFGetTypeID(val) != CFNumberGetTypeID() {
				return None;
			}
			let mut out = T::default();
			(CFNumberGetValue(val, ty, (&raw mut out).cast::<c_void>()) != 0).then_some(out)
		}
	}

	/// On-screen windows, front to back. Bounds and owner PIDs need no
	/// screen-recording permission.
	fn cg_windows() -> Vec<CgWindowInfo> {
		// SAFETY: returns an owned CFArray or null.
		let Some(arr) = CfRef::take(unsafe {
			CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_ON_SCREEN_ONLY, K_CG_NULL_WINDOW_ID)
		}) else {
			return Vec::new();
		};
		let mut out = Vec::new();
		// SAFETY: type IDs are checked before every dictionary/number access.
		unsafe {
			if arr.type_id() != CFArrayGetTypeID() {
				return out;
			}
			let dict_tid = CFDictionaryGetTypeID();
			for idx in 0..CFArrayGetCount(arr.as_ptr()) {
				let dict = CFArrayGetValueAtIndex(arr.as_ptr(), idx);
				if dict.is_null() || CFGetTypeID(dict) != dict_tid {
					continue;
				}
				let id = cf_dict_number::<i64>(dict, kCGWindowNumber, K_CF_NUMBER_SINT64);
				let pid = cf_dict_number::<i64>(dict, kCGWindowOwnerPID, K_CF_NUMBER_SINT64);
				let (Some(id), Some(pid)) =
					(id.and_then(|v| u32::try_from(v).ok()), pid.and_then(|v| i32::try_from(v).ok()))
				else {
					continue;
				};
				if crate::computer::indicator::is_indicator_pid(pid) {
					continue;
				}
				let alpha =
					cf_dict_number::<f64>(dict, kCGWindowAlpha, K_CF_NUMBER_FLOAT64).unwrap_or(1.0);
				let bounds = CFDictionaryGetValue(dict, kCGWindowBounds);
				let mut rect = CgRect::default();
				if bounds.is_null()
					|| CFGetTypeID(bounds) != dict_tid
					|| !CGRectMakeWithDictionaryRepresentation(bounds, &raw mut rect)
				{
					continue;
				}
				out.push(CgWindowInfo {
					id,
					pid,
					alpha,
					x: rect.origin.x,
					y: rect.origin.y,
					width: rect.size.width,
					height: rect.size.height,
				});
			}
		}
		out
	}

	/// On-screen visible windows for one PID (alpha > 0, positive size,
	/// indicator excluded).
	pub fn visible_windows_for_pid(pid: i32) -> Vec<crate::computer::scope::Rect> {
		cg_windows()
			.into_iter()
			.filter(|w| w.pid == pid && w.alpha > 0.0 && w.width > 1.0 && w.height > 1.0)
			.map(|w| crate::computer::scope::Rect::new(w.x, w.y, w.width, w.height))
			.collect()
	}

	/// Current logical bounds of a specific on-screen `CGWindowID`, if still
	/// visible.
	pub fn window_bounds_by_id(window_id: u32) -> Option<crate::computer::scope::Rect> {
		cg_windows()
			.into_iter()
			.find(|w| w.id == window_id && w.alpha > 0.0 && w.width > 1.0 && w.height > 1.0)
			.map(|w| crate::computer::scope::Rect::new(w.x, w.y, w.width, w.height))
	}

	/// All visible on-screen windows across all non-indicator processes.
	pub fn all_visible_windows() -> Vec<crate::computer::indicator::VisibleWindow> {
		cg_windows()
			.into_iter()
			.filter(|w| w.alpha > 0.0 && w.width > 1.0 && w.height > 1.0)
			.map(|w| crate::computer::indicator::VisibleWindow {
				pid:       w.pid,
				window_id: w.id,
				bounds:    crate::computer::scope::Rect::new(w.x, w.y, w.width, w.height),
			})
			.collect()
	}

	/// On-screen visible windows for `pid` with optional window titles from
	/// CoreGraphics (`kCGWindowName`), falling back to AX `AXTitle` when
	/// `need_titles` is requested and Accessibility is granted.
	pub fn visible_window_candidates_for_pid(
		pid: i32,
		need_titles: bool,
	) -> Vec<super::WindowCandidate> {
		// SAFETY: returns an owned CFArray or null.
		let Some(arr) = CfRef::take(unsafe {
			CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_ON_SCREEN_ONLY, K_CG_NULL_WINDOW_ID)
		}) else {
			return Vec::new();
		};
		let mut out = Vec::new();
		let mut cg_infos = Vec::new();
		// SAFETY: type IDs are checked before every dictionary/number/string access.
		unsafe {
			if arr.type_id() != CFArrayGetTypeID() {
				return out;
			}
			let dict_tid = CFDictionaryGetTypeID();
			for idx in 0..CFArrayGetCount(arr.as_ptr()) {
				let dict = CFArrayGetValueAtIndex(arr.as_ptr(), idx);
				if dict.is_null() || CFGetTypeID(dict) != dict_tid {
					continue;
				}
				let id = cf_dict_number::<i64>(dict, kCGWindowNumber, K_CF_NUMBER_SINT64);
				let owner_pid = cf_dict_number::<i64>(dict, kCGWindowOwnerPID, K_CF_NUMBER_SINT64);
				let (Some(id), Some(owner_pid)) = (
					id.and_then(|v| u32::try_from(v).ok()),
					owner_pid.and_then(|v| i32::try_from(v).ok()),
				) else {
					continue;
				};
				if owner_pid != pid || crate::computer::indicator::is_indicator_pid(owner_pid) {
					continue;
				}
				let alpha =
					cf_dict_number::<f64>(dict, kCGWindowAlpha, K_CF_NUMBER_FLOAT64).unwrap_or(1.0);
				let bounds = CFDictionaryGetValue(dict, kCGWindowBounds);
				let mut rect = CgRect::default();
				if bounds.is_null()
					|| CFGetTypeID(bounds) != dict_tid
					|| !CGRectMakeWithDictionaryRepresentation(bounds, &raw mut rect)
				{
					continue;
				}
				if alpha <= 0.0 || rect.size.width <= 1.0 || rect.size.height <= 1.0 {
					continue;
				}
				let title = if need_titles {
					let raw_name = CFDictionaryGetValue(dict, kCGWindowName);
					CfRef::retain(raw_name)
						.and_then(|s| cf_to_string(&s))
						.map(|s| s.trim().to_string())
						.filter(|s| !s.is_empty())
				} else {
					None
				};
				cg_infos.push(CgWindowInfo {
					id,
					pid: owner_pid,
					alpha,
					x: rect.origin.x,
					y: rect.origin.y,
					width: rect.size.width,
					height: rect.size.height,
				});
				out.push(super::WindowCandidate {
					pid: owner_pid,
					window_id: id,
					x: rect.origin.x,
					y: rect.origin.y,
					width: rect.size.width,
					height: rect.size.height,
					title,
				});
			}
		}

		// Fall back to AX window titles when CGWindowName is absent (e.g. apps
		// that expose window titles only via Accessibility).
		if need_titles
			&& out.iter().any(|w| w.title.is_none())
			&& crate::computer::permissions::accessibility_granted()
		{
			// SAFETY: creates a newly owned AXUIElementRef for `pid` (or null).
			let app_elem = CfRef::take(unsafe { AXUIElementCreateApplication(pid) });
			if let Some(app_elem) = app_elem {
				// SAFETY: valid AXUIElementRef and positive timeout.
				unsafe {
					let _ = AXUIElementSetMessagingTimeout(app_elem.as_ptr(), 0.5);
				}
				for ax_win in collect_app_windows(&app_elem) {
					let Some(frame) = ax_frame(&ax_win) else {
						continue;
					};
					let Some(wid) = match_window_id(&cg_infos, pid, frame) else {
						continue;
					};
					let Some(title) = ax_string(&ax_win, "AXTitle")
						.map(|s| s.trim().to_string())
						.filter(|s| !s.is_empty())
					else {
						continue;
					};
					if let Some(candidate) = out
						.iter_mut()
						.find(|c| c.window_id == wid && c.title.is_none())
					{
						candidate.title = Some(title);
					}
				}
			}
		}
		out
	}

	/// Clear all cached AX snapshots (called on display scope transitions per
	/// M2).
	pub fn clear_snapshot_history() {
		with_store(|store| *store = AxHistory::default());
	}

	/// Move and resize a window belonging to `pid` (matched by `window_id`) to
	/// `(x, y, width, height)` in CoreGraphics logical points via Accessibility.
	///
	/// Returns `Ok(true)` if restored, `Ok(false)` if the process or window no
	/// longer exists, or `Err` if setting `AXPosition`/`AXSize` failed.
	pub fn set_window_frame(
		pid: i32,
		window_id: u32,
		x: f64,
		y: f64,
		width: f64,
		height: f64,
	) -> Result<bool, String> {
		if pid <= 0 {
			return Ok(false);
		}
		// SAFETY: `libc::kill(pid, 0)` only checks process liveness.
		if unsafe { libc::kill(pid, 0) } != 0 {
			return Ok(false);
		}
		// SAFETY: returns a newly created AXUIElementRef for `pid` or null.
		let Some(app_elem) = CfRef::take(unsafe { AXUIElementCreateApplication(pid) }) else {
			return Ok(false);
		};
		// SAFETY: valid AXUIElementRef and positive timeout in seconds.
		unsafe {
			let _ = AXUIElementSetMessagingTimeout(app_elem.as_ptr(), 1.0);
		}
		let cg_wins = cg_windows();
		let windows = collect_app_windows(&app_elem);
		let target_win = windows.into_iter().find(|w| {
			ax_frame(w)
				.and_then(|frame| super::match_window_id(&cg_wins, pid, frame))
				.is_some_and(|id| id == window_id)
		});
		let Some(win) = target_win else {
			return Ok(false);
		};
		// SAFETY: valid AXUIElementRef and positive timeout in seconds.
		unsafe {
			let _ = AXUIElementSetMessagingTimeout(win.as_ptr(), 1.0);
		}
		let pos_key =
			cf_string("AXPosition").ok_or_else(|| "CFString AXPosition failed".to_string())?;
		let size_key = cf_string("AXSize").ok_or_else(|| "CFString AXSize failed".to_string())?;
		let point = CgPoint { x, y };
		let size = CgSize { width, height };
		// SAFETY: `point` and `size` match `K_AX_VALUE_TYPE_CG_POINT` /
		// `K_AX_VALUE_TYPE_CG_SIZE`.
		let pos_val = CfRef::take(unsafe {
			AXValueCreate(K_AX_VALUE_TYPE_CG_POINT, (&raw const point).cast::<c_void>())
		})
		.ok_or_else(|| "AXValueCreate CGPoint failed".to_string())?;
		// SAFETY: `size` matches `K_AX_VALUE_TYPE_CG_SIZE`.
		let size_val = CfRef::take(unsafe {
			AXValueCreate(K_AX_VALUE_TYPE_CG_SIZE, (&raw const size).cast::<c_void>())
		})
		.ok_or_else(|| "AXValueCreate CGSize failed".to_string())?;
		// SAFETY: valid AXUIElementRef, CFString key, and AXValueRef.
		let pos_err =
			unsafe { AXUIElementSetAttributeValue(win.as_ptr(), pos_key.as_ptr(), pos_val.as_ptr()) };
		if pos_err != K_AX_ERROR_SUCCESS {
			return Err(format!("AX set position failed: pos={pos_err}"));
		}
		if ax_is_settable(&win, "AXSize") {
			// SAFETY: valid AXUIElementRef, CFString key, and AXValueRef.
			let size_err = unsafe {
				AXUIElementSetAttributeValue(win.as_ptr(), size_key.as_ptr(), size_val.as_ptr())
			};
			if size_err != K_AX_ERROR_SUCCESS {
				return Err(format!("AX set size failed: size={size_err}"));
			}
		}
		Ok(true)
	}

	/// Resolve running PIDs matching any entry in `excluded` (bundle id or
	/// `exe:` path) so `ScreenCaptureKit` can exclude their windows natively
	/// (K6).
	pub fn running_pids_matching_exclusions(excluded: &[String]) -> Vec<i32> {
		if excluded.is_empty() {
			return Vec::new();
		}
		let mut pids: Vec<i32> = Vec::new();
		let mut seen_pids = std::collections::HashSet::new();
		for w in cg_windows() {
			if !seen_pids.insert(w.pid) {
				continue;
			}
			let pid_str = w.pid.to_string();
			if let Ok(meta) = identify(Some(pid_str.as_str()))
				&& guard(&meta, excluded).is_err()
			{
				pids.push(w.pid);
			}
		}
		pids
	}

	/// Role/subrole/identifier; secure fields never have their identifier read.
	fn facts(node: &CfRef) -> ChildFacts {
		let role = ax_string(node, "AXRole").unwrap_or_default();
		let subrole = ax_string(node, "AXSubrole").unwrap_or_default();
		let identifier = if is_secure_field(&role, &subrole) {
			None
		} else {
			ax_string(node, "AXIdentifier")
		};
		ChildFacts { role, subrole, identifier }
	}

	fn name_previews(node: &CfRef) -> (Option<String>, Option<String>, Option<String>) {
		(
			non_empty_preview(ax_string(node, "AXTitle"), MAX_VALUE_PREVIEW_CHARS),
			non_empty_preview(ax_string(node, "AXDescription"), MAX_VALUE_PREVIEW_CHARS),
			non_empty_preview(ax_string(node, "AXPlaceholderValue"), MAX_VALUE_PREVIEW_CHARS),
		)
	}

	/// Role-actionable, or a non-structural node exposing `AXPress`.
	fn is_actionable(node: &CfRef, role: &str) -> bool {
		is_actionable_role(role)
			|| (!is_structural_container(role) && ax_actions(node).iter().any(|a| a == "AXPress"))
	}

	#[derive(Clone)]
	struct MacNode(CfRef);

	impl AxNode for MacNode {
		fn facts(&self) -> ChildFacts {
			facts(&self.0)
		}

		fn children(&self) -> Vec<Self> {
			ax_element_array(&self.0, "AXChildren")
				.into_iter()
				.map(|c| {
					set_timeout(&c);
					Self(c)
				})
				.collect()
		}

		fn title(&self) -> Option<String> {
			ax_string(&self.0, "AXTitle")
		}

		fn live_name_hash(&self) -> String {
			let (t, l, p) = name_previews(&self.0);
			name_hash(t.as_deref(), l.as_deref(), p.as_deref())
		}
	}

	/// `[node, parent, …]` up to and including the first `AXWindow` or
	/// `AXApplication` ancestor (bounded).
	fn chain_up(node: &CfRef) -> Vec<(CfRef, ChildFacts)> {
		let mut chain = vec![(node.clone(), facts(node))];
		while chain.len() < 64 {
			let (last, last_facts) = &chain[chain.len() - 1];
			if matches!(last_facts.role.as_str(), "AXWindow" | "AXApplication") {
				break;
			}
			let Some(parent) = ax_element_attr(last, "AXParent") else {
				break;
			};
			set_timeout(&parent);
			let parent_facts = facts(&parent);
			chain.push((parent, parent_facts));
		}
		chain
	}

	/// Selector for `chain[0]` computed bottom-up; `None` outside a window,
	/// for unaddressable nodes, or when the app id issues no refs.
	fn selector_from_chain(chain: &[(CfRef, ChildFacts)], app_id: &str) -> Option<AxSelector> {
		if !app_id_issues_refs(app_id) {
			return None;
		}
		let w = chain.iter().position(|(_, f)| f.role == "AXWindow")?;
		if w == 0 {
			return None;
		}
		let mut steps = Vec::with_capacity(w);
		for i in 0..w {
			let siblings = ax_element_array(&chain[i + 1].0, "AXChildren");
			let idx = siblings.iter().position(|s| s.equals(&chain[i].0))?;
			let sib_facts: Vec<ChildFacts> = siblings.iter().map(facts).collect();
			steps.push(child_steps(&sib_facts).swap_remove(idx)?);
		}
		let key = steps.remove(0);
		steps.reverse();
		Some(AxSelector {
			app: app_id.to_string(),
			key,
			path: steps,
			v: SELECTOR_VERSION,
			window: window_key(&chain[w].1),
		})
	}

	/// Everything needed to finalize one element record.
	struct Parts {
		handle:            CfRef,
		role:              String,
		subrole:           Option<String>,
		title:             Option<String>,
		label:             Option<String>,
		placeholder:       Option<String>,
		identifier:        Option<String>,
		value:             Option<String>,
		enabled:           bool,
		actionable:        bool,
		in_dialog:         bool,
		dialog_text:       Option<String>,
		frame:             (f64, f64, f64, f64),
		selector:          Option<AxSelector>,
		window_id:         Option<u32>,
		window_title_hash: Option<String>,
	}

	fn finish(meta: &AppMeta, id: u32, p: Parts) -> StoredElement<CfRef> {
		let name = name_hash(p.title.as_deref(), p.label.as_deref(), p.placeholder.as_deref());
		let reference = p.selector.as_ref().map(AxSelector::reference);
		let identity = reference
			.clone()
			.unwrap_or_else(|| fallback_identity(&meta.app_id));
		let token = element_token(
			&identity,
			&p.role,
			p.subrole.as_deref(),
			&name,
			false,
			p.dialog_text.as_deref(),
		);
		let (x, y, width, height) = p.frame;
		StoredElement {
			record:            AxElementRecord {
				id,
				role: p.role,
				subrole: p.subrole,
				title: p.title,
				label: p.label,
				placeholder: p.placeholder,
				identifier: p.identifier,
				value_preview: p.value,
				enabled: p.enabled,
				actionable: p.actionable,
				in_dialog: p.in_dialog,
				dialog_text: p.dialog_text,
				x,
				y,
				width,
				height,
				reference,
				selector: p.selector.as_ref().map(AxSelector::canonical_json),
				token,
				window_id: p.window_id,
				surface_only: false,
			},
			handle:            p.handle,
			selector:          p.selector,
			name_hash:         name,
			window_title_hash: p.window_title_hash,
		}
	}

	/// Build a fresh element from a live chain (`chain[0]` is the target).
	fn build_element(
		meta: &AppMeta,
		chain: &[(CfRef, ChildFacts)],
		selector: Option<AxSelector>,
		cg: &[CgWindowInfo],
		window_id_hint: Option<u32>,
	) -> Result<StoredElement<CfRef>, AxError> {
		if chain
			.iter()
			.any(|(_, f)| is_secure_field(&f.role, &f.subrole))
		{
			return Err(AxError::SecureFieldBlocked);
		}
		let (node, f) = &chain[0];
		if ax_pid(node) != Some(meta.pid) {
			return Err(AxError::ElementStale("element belongs to a different process".into()));
		}
		if f.role.is_empty() {
			return Err(AxError::ElementStale("element no longer exposes a role".into()));
		}
		let selector = selector.or_else(|| selector_from_chain(chain, &meta.app_id));
		let window = chain
			.iter()
			.find(|(_, f)| f.role == "AXWindow")
			.map(|(n, _)| n);
		let window_title_hash = window.map(|w| window_title_hash(ax_string(w, "AXTitle").as_deref()));
		let window_id = window_id_hint.or_else(|| {
			window
				.and_then(ax_frame)
				.and_then(|fr| match_window_id(cg, meta.pid, fr))
		});
		let dialog_text = chain
			.iter()
			.rev()
			.find(|(_, f)| is_dialog_container(&f.role, &f.subrole))
			.map(|(n, _)| collect_dialog_text(n));
		let (title, label, placeholder) = name_previews(node);
		Ok(finish(meta, 1, Parts {
			handle: node.clone(),
			role: f.role.clone(),
			subrole: (!f.subrole.is_empty()).then(|| f.subrole.clone()),
			title,
			label,
			placeholder,
			identifier: non_empty_preview(f.identifier.clone(), MAX_VALUE_PREVIEW_CHARS),
			value: non_empty_preview(ax_string(node, "AXValue"), MAX_VALUE_PREVIEW_CHARS),
			enabled: ax_bool(node, "AXEnabled").unwrap_or(true),
			actionable: is_actionable(node, &f.role),
			in_dialog: dialog_text.is_some(),
			dialog_text: dialog_text.flatten(),
			frame: ax_frame(node).unwrap_or((0.0, 0.0, 0.0, 0.0)),
			selector,
			window_id,
			window_title_hash,
		}))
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

	static NEXT_SNAPSHOT_ID: AtomicU32 = AtomicU32::new(1);

	fn with_store<R>(f: impl FnOnce(&mut AxHistory<CfRef>) -> R) -> R {
		static STORE: OnceLock<Mutex<AxHistory<CfRef>>> = OnceLock::new();
		let mut guard = STORE
			.get_or_init(|| Mutex::new(AxHistory::default()))
			.lock()
			.unwrap_or_else(PoisonError::into_inner);
		f(&mut guard)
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

	/// Public record for a stored snapshot.
	fn snapshot_record(meta: &AppMeta, snap: &StoredSnapshot<CfRef>) -> AxSnapshotRecord {
		AxSnapshotRecord {
			snapshot_id:   snap.snapshot_id,
			app_name:      meta.app_name.clone(),
			bundle_id:     meta.bundle_id.clone(),
			pid:           meta.pid,
			app_id:        meta.app_id.clone(),
			window_titles: snap.window_titles.clone(),
			truncated:     snap.truncated,
			elements:      snap.elements.iter().map(|e| e.record.clone()).collect(),
		}
	}

	/// Cache a freshly resolved element as a one-element snapshot so the
	/// returned `(snapshot_id, element_id = 1)` is usable by `ax_*`.
	fn cache_resolved(
		meta: AppMeta,
		element: StoredElement<CfRef>,
	) -> (AxSnapshotRecord, AxElementRecord) {
		let snapshot_id = NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::SeqCst);
		let record = element.record.clone();
		let stored = StoredSnapshot {
			snapshot_id,
			truncated: false,
			window_titles: Vec::new(),
			elements: vec![element],
		};
		let snap = snapshot_record(&meta, &stored);
		with_store(|s| s.insert(meta, stored, true));
		(snap, record)
	}

	/// Inspect actionable Accessibility elements of `app` (or the frontmost
	/// app). The exclusion policy is applied before any AX read of the app.
	///
	/// Secure/password fields and their subtrees are never listed or read.
	///
	/// # Errors
	/// [`AxError::AppNotFound`] or [`AxError::AppExcluded`].
	pub fn inspect_elements(
		app: Option<&str>,
		limit: Option<u32>,
		excluded: &[String],
	) -> Result<AxSnapshotRecord, AxError> {
		let meta = identify(app)?;
		guard(&meta, excluded)?;
		let max_elements = clamp_element_limit(limit);
		let collect_cap = max_elements.saturating_mul(3);
		let app_elem = app_element(meta.pid)?;
		let windows = collect_app_windows(&app_elem);
		let cg = cg_windows();
		let issues_refs = app_id_issues_refs(&meta.app_id);

		struct WinCtx {
			key:        Option<AxWindowKey>,
			title_hash: String,
			id:         Option<u32>,
		}

		struct WalkFrame {
			node:        CfRef,
			facts:       ChildFacts,
			is_root:     bool,
			/// Steps from the window to the parent; `None` = unaddressable.
			path:        Option<Vec<AxStep>>,
			step:        Option<AxStep>,
			win:         Rc<WinCtx>,
			in_dialog:   bool,
			dialog_text: Option<String>,
		}

		let mut window_titles: Vec<String> = Vec::new();
		let mut stack: Vec<WalkFrame> = windows
			.into_iter()
			.map(|w| {
				let f = facts(&w);
				let title = ax_string(&w, "AXTitle");
				if let Some(t) = non_empty_preview(title.clone(), MAX_VALUE_PREVIEW_CHARS) {
					window_titles.push(t);
				}
				let win = Rc::new(WinCtx {
					key:        (f.role == "AXWindow").then(|| window_key(&f)),
					title_hash: window_title_hash(title.as_deref()),
					id:         ax_frame(&w).and_then(|fr| match_window_id(&cg, meta.pid, fr)),
				});
				WalkFrame {
					node: w,
					facts: f,
					is_root: true,
					path: Some(Vec::new()),
					step: None,
					win,
					in_dialog: false,
					dialog_text: None,
				}
			})
			.collect();
		// LIFO stack: first window on top.
		stack.reverse();
		let mut candidates: Vec<Parts> = Vec::new();
		let mut seen = 0usize;
		let mut truncated = false;

		while let Some(frame) = stack.pop() {
			seen += 1;
			if seen > MAX_DFS_NODES || candidates.len() >= collect_cap {
				truncated = true;
				break;
			}

			let ChildFacts { role, subrole, identifier } = frame.facts;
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

			// Queue children in visual order (reverse onto LIFO stack), with
			// their structural steps computed from the full sibling list.
			let mut children = ax_element_array(&frame.node, "AXChildren");
			let budget = (MAX_DFS_NODES + 1).saturating_sub(seen + stack.len());
			if children.len() > budget {
				children.truncate(budget);
				truncated = true;
			}
			let child_facts: Vec<ChildFacts> = children.iter().map(facts).collect();
			let steps = child_steps(&child_facts);
			let child_path = if frame.is_root {
				frame.path.clone()
			} else {
				match (&frame.path, &frame.step) {
					(Some(p), Some(s)) => {
						let mut p = p.clone();
						p.push(s.clone());
						Some(p)
					},
					_ => None,
				}
			};
			let queued =
				children
					.into_iter()
					.zip(child_facts)
					.zip(steps)
					.map(|((node, facts), step)| WalkFrame {
						node,
						facts,
						is_root: false,
						path: child_path.clone(),
						step,
						win: Rc::clone(&frame.win),
						in_dialog,
						dialog_text: dialog_text.clone(),
					});
			stack.extend(queued.rev());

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

			let Some(frame_rect) = ax_frame(&frame.node) else {
				continue;
			};

			let (title, label, placeholder) = name_previews(&frame.node);
			let value = non_empty_preview(ax_string(&frame.node, "AXValue"), MAX_VALUE_PREVIEW_CHARS);
			let enabled = ax_bool(&frame.node, "AXEnabled").unwrap_or(true);
			let actionable = role_actionable || has_press_action;

			// Skip unnamed non-actionable static noise.
			if !actionable && title.is_none() && label.is_none() && value.is_none() {
				continue;
			}

			let selector = match (&frame.win.key, &frame.path, &frame.step) {
				(Some(window), Some(path), Some(key)) if issues_refs && !frame.is_root => {
					Some(AxSelector {
						app:    meta.app_id.clone(),
						key:    key.clone(),
						path:   path.clone(),
						v:      SELECTOR_VERSION,
						window: window.clone(),
					})
				},
				_ => None,
			};

			candidates.push(Parts {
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
				identifier: non_empty_preview(identifier, MAX_VALUE_PREVIEW_CHARS),
				value,
				enabled,
				actionable,
				in_dialog,
				dialog_text,
				frame: frame_rect,
				selector,
				window_id: frame.win.id,
				window_title_hash: frame.win.key.as_ref().map(|_| frame.win.title_hash.clone()),
			});
		}

		candidates.sort_by_key(|c| element_sort_key(c.actionable, c.enabled, c.frame.0, c.frame.1));
		if candidates.len() > max_elements {
			truncated = true;
			candidates.truncate(max_elements);
		}

		let snapshot_id = NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::SeqCst);
		let stored: Vec<StoredElement<CfRef>> = candidates
			.into_iter()
			.enumerate()
			.map(|(idx, parts)| finish(&meta, u32::try_from(idx + 1).unwrap_or(u32::MAX), parts))
			.collect();
		let stored = StoredSnapshot { snapshot_id, truncated, window_titles, elements: stored };
		let snap = snapshot_record(&meta, &stored);
		with_store(|s| s.insert(meta, stored, false));
		Ok(snap)
	}

	fn lookup(
		snapshot_id: u32,
		element_id: u32,
	) -> Result<(AppMeta, StoredElement<CfRef>), AxError> {
		with_store(|s| s.element(snapshot_id, element_id)).ok_or_else(|| {
			AxError::ElementStale(format!(
				"element #{element_id} in snapshot {snapshot_id} is unavailable; call \
				 inspect_elements first"
			))
		})
	}

	/// Resolve `selector` freshly from the app root.
	fn resolve_fresh(
		meta: &AppMeta,
		selector: &AxSelector,
		expect: ResolveExpect<'_>,
	) -> Result<StoredElement<CfRef>, AxError> {
		let app = app_element(meta.pid)?;
		let windows = collect_app_windows(&app)
			.into_iter()
			.map(|w| {
				set_timeout(&w);
				MacNode(w)
			})
			.collect();
		let (node, _window) = resolve_selector(windows, selector, expect)?;
		build_element(meta, &chain_up(&node.0), Some(selector.clone()), &cg_windows(), None)
	}

	/// Re-apply policy, liveness, and a fresh structural resolution for a
	/// cached element. Selector-less elements fall back to the cached handle
	/// with a live name check.
	fn fresh_from_stored(
		meta: &AppMeta,
		stored: &StoredElement<CfRef>,
		excluded: &[String],
	) -> Result<StoredElement<CfRef>, AxError> {
		guard(meta, excluded)?;
		if !pid_alive(meta.pid) {
			with_store(|s| s.remove_pid(meta.pid));
			return Err(AxError::ElementStale("target application exited".into()));
		}
		if let Some(selector) = &stored.selector {
			return resolve_fresh(meta, selector, ResolveExpect {
				window_title_hash: stored.window_title_hash.as_deref(),
				name_hash:         Some(&stored.name_hash),
			});
		}
		set_timeout(&stored.handle);
		let live = build_element(meta, &chain_up(&stored.handle), None, &cg_windows(), None)?;
		if live.name_hash != stored.name_hash {
			return Err(AxError::TargetMismatch("element name changed since inspection".into()));
		}
		Ok(live)
	}

	/// Window/app-level context for an unsupported surface (not cached).
	fn surface_target(meta: &AppMeta, win: &CgWindowInfo) -> (AxSnapshotRecord, AxElementRecord) {
		let token = element_token(
			&surface_identity(&meta.app_id, Some(win.id)),
			"AXWindow",
			None,
			&name_hash(None, None, None),
			false,
			None,
		);
		let record = AxElementRecord {
			id: 1,
			role: "AXWindow".into(),
			subrole: None,
			title: None,
			label: None,
			placeholder: None,
			identifier: None,
			value_preview: None,
			enabled: true,
			actionable: false,
			in_dialog: false,
			dialog_text: None,
			x: win.x,
			y: win.y,
			width: win.width,
			height: win.height,
			reference: None,
			selector: None,
			token,
			window_id: Some(win.id),
			surface_only: true,
		};
		let snapshot_id = NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::SeqCst);
		let snap = AxSnapshotRecord {
			snapshot_id,
			app_name: meta.app_name.clone(),
			bundle_id: meta.bundle_id.clone(),
			pid: meta.pid,
			app_id: meta.app_id.clone(),
			window_titles: Vec::new(),
			truncated: false,
			elements: vec![record.clone()],
		};
		(snap, record)
	}

	/// Hit-test logical point `(x, y)` (global, top-left origin). The owning
	/// app is found via `CGWindowList` and checked against the exclusion
	/// policy before any AX call on it.
	fn hit_test(
		x: f64,
		y: f64,
		excluded: &[String],
	) -> Result<(AxSnapshotRecord, AxElementRecord), AxError> {
		if !x.is_finite() || !y.is_finite() {
			return Err(AxError::TargetUnverifiable("ax_error"));
		}
		let cg = cg_windows();
		let win = *topmost_window_at(&cg, x, y).ok_or(AxError::TargetUnverifiable("ax_error"))?;
		let meta = identify_pid(win.pid);
		guard(&meta, excluded)?;
		let app = app_element(meta.pid)?;

		let mut outcome = (HitClass::Unverifiable("ax_error"), None);
		for _attempt in 0..2 {
			let start = Instant::now();
			let mut raw: *const c_void = std::ptr::null();
			#[allow(clippy::cast_possible_truncation, reason = "AX takes f32 screen points")]
			// SAFETY: valid app AXUIElement; writes a retained element on success.
			let err = unsafe {
				AXUIElementCopyElementAtPosition(app.as_ptr(), x as f32, y as f32, &raw mut raw)
			};
			let hit = if err == K_AX_ERROR_SUCCESS {
				CfRef::take(raw)
			} else {
				None
			};
			let role = hit.as_ref().map(|h| {
				set_timeout(h);
				ax_string(h, "AXRole").unwrap_or_default()
			});
			let elapsed = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
			let err = if err == K_AX_ERROR_SUCCESS && hit.is_none() {
				-1
			} else {
				err
			};
			let class = classify_hit_test(err, elapsed, role.as_deref());
			outcome = (class, hit);
			if !matches!(class, HitClass::Unverifiable(_)) {
				break;
			}
		}

		match outcome {
			(HitClass::Element, Some(hit)) => {
				let chain = chain_up(&hit);
				if chain
					.iter()
					.any(|(_, f)| is_secure_field(&f.role, &f.subrole))
				{
					return Err(AxError::SecureFieldBlocked);
				}
				let top = chain
					.iter()
					.position(|(_, f)| matches!(f.role.as_str(), "AXWindow" | "AXApplication"))
					.unwrap_or(chain.len());
				// Nearest actionable ancestor (or self); otherwise the hit itself.
				let target = (0..top)
					.find(|&i| is_actionable(&chain[i].0, &chain[i].1.role))
					.unwrap_or(0);
				let element = build_element(&meta, &chain[target..], None, &cg, Some(win.id))?;
				Ok(cache_resolved(meta, element))
			},
			(HitClass::Surface, _) => Ok(surface_target(&meta, &win)),
			(HitClass::Unverifiable(reason), _) => Err(AxError::TargetUnverifiable(reason)),
			(HitClass::Element, None) => Err(AxError::TargetUnverifiable("ax_error")),
		}
	}

	/// Resolve exactly one target freshly and cache it as a one-element
	/// snapshot (`element_id` 1) for subsequent `ax_*` commits:
	/// - `snapshot_id` + `element_id`: cached element, re-resolved live;
	/// - `reference`: an `r1_` ref from history, or canonical selector JSON
	///   (replay; no stored expectations);
	/// - `point`: logical-point hit-test (stage-03 P2 classification).
	///
	/// # Errors
	/// [`AxError::ElementStale`], [`AxError::ElementAmbiguous`],
	/// [`AxError::TargetMismatch`], [`AxError::TargetUnverifiable`],
	/// [`AxError::SecureFieldBlocked`], [`AxError::AppExcluded`],
	/// [`AxError::AppNotFound`], or [`AxError::ActionFailed`] for an invalid
	/// argument combination.
	pub fn resolve_target(
		snapshot_id: Option<u32>,
		element_id: Option<u32>,
		reference: Option<&str>,
		point: Option<(f64, f64)>,
		excluded: &[String],
	) -> Result<(AxSnapshotRecord, AxElementRecord), AxError> {
		let reference = reference.map(str::trim).filter(|r| !r.is_empty());
		match (snapshot_id, element_id, reference, point) {
			(Some(sid), Some(eid), None, None) => {
				let (meta, stored) = lookup(sid, eid)?;
				let element = fresh_from_stored(&meta, &stored, excluded)?;
				Ok(cache_resolved(meta, element))
			},
			(None, None, Some(r), None) if is_selector_json(r) => {
				let selector = AxSelector::parse(r)?;
				let meta = identify_app_id(&selector.app)?;
				guard(&meta, excluded)?;
				let element = resolve_fresh(&meta, &selector, ResolveExpect::default())?;
				Ok(cache_resolved(meta, element))
			},
			(None, None, Some(r), None) => {
				let (meta, stored) =
					with_store(|s| s.element_by_ref(r, excluded))?.ok_or_else(|| {
						AxError::ElementStale(format!("ref {r} is unknown; call inspect_elements first"))
					})?;
				let element = fresh_from_stored(&meta, &stored, excluded)?;
				Ok(cache_resolved(meta, element))
			},
			(None, None, None, Some((x, y))) => hit_test(x, y, excluded),
			_ => Err(AxError::ActionFailed(
				"resolve_target requires exactly one of snapshot_id+element_id, reference, or point"
					.into(),
			)),
		}
	}

	/// Ref-keyed diff of inspected snapshot `to_snapshot_id` against
	/// `from_snapshot_id` (or the previous inspection of the same app).
	///
	/// # Errors
	/// [`AxError::ElementStale`] when a snapshot is unknown/evicted or the two
	/// belong to different apps; [`AxError::AppExcluded`].
	pub fn diff_snapshots(
		from_snapshot_id: Option<u32>,
		to_snapshot_id: u32,
		excluded: &[String],
	) -> Result<AxDiff, AxError> {
		let stale = |id: u32| AxError::ElementStale(format!("snapshot {id} is unavailable"));
		let (meta, new) =
			with_store(|s| s.inspected(to_snapshot_id)).ok_or_else(|| stale(to_snapshot_id))?;
		guard(&meta, excluded)?;
		let from_id = match from_snapshot_id {
			Some(id) => id,
			None => {
				with_store(|s| s.previous_inspected(meta.pid, to_snapshot_id)).ok_or_else(|| {
					AxError::ElementStale("no earlier snapshot of this app to diff against".into())
				})?
			},
		};
		let (old_meta, old) = with_store(|s| s.inspected(from_id)).ok_or_else(|| stale(from_id))?;
		if old_meta.pid != meta.pid || old_meta.app_id != meta.app_id {
			return Err(AxError::ElementStale("snapshots belong to different applications".into()));
		}
		let records = |s: &StoredSnapshot<CfRef>| -> Vec<AxElementRecord> {
			s.elements.iter().map(|e| e.record.clone()).collect()
		};
		Ok(diff_elements(from_id, to_snapshot_id, &records(&old), &records(&new)))
	}

	/// Return the exact inspected diff baseline after reapplying policy.
	/// Transient resolutions are not inspections.
	///
	/// # Errors
	/// [`AxError::ElementStale`] when `snapshot_id` is unknown/evicted or not
	/// an inspection; [`AxError::AppExcluded`].
	pub fn previous_snapshot(
		snapshot_id: u32,
		excluded: &[String],
	) -> Result<AxSnapshotRecord, AxError> {
		let (meta, snap) = with_store(|s| s.inspected(snapshot_id))
			.ok_or_else(|| AxError::ElementStale(format!("snapshot {snapshot_id} is unavailable")))?;
		guard(&meta, excluded)?;
		Ok(snapshot_record(&meta, &snap))
	}

	/// Commit-time check: policy, liveness, fresh resolution, live state, and
	/// token equality, all immediately before the AX write.
	fn commit_target(
		snapshot_id: u32,
		element_id: u32,
		token: &str,
		excluded: &[String],
	) -> Result<(CfRef, AxActionRecord), AxError> {
		let (meta, stored) = lookup(snapshot_id, element_id)?;
		let live = fresh_from_stored(&meta, &stored, excluded)?;
		verify_live_element_state(
			meta.pid,
			&stored.record.role,
			ax_pid(&live.handle),
			&live.record.role,
			live.record.subrole.as_deref().unwrap_or(""),
			live.record.enabled,
		)?;
		if token.is_empty() || live.record.token != token {
			return Err(AxError::TargetMismatch(
				"element no longer matches the verified target token".into(),
			));
		}
		let label = describe_element(
			&live.record.role,
			live.record.title.as_deref(),
			live.record.label.as_deref(),
			live.record.placeholder.as_deref(),
		);
		Ok((live.handle, AxActionRecord {
			snapshot_id,
			element_id,
			role: live.record.role,
			label,
			app_name: meta.app_name,
			pid: meta.pid,
		}))
	}

	/// Read-only inspection of the frontmost app's currently focused AX
	/// element. Checks app exclusions before any AX read and blocks
	/// `AXSecureTextField` with [`AxError::SecureFieldBlocked`].
	///
	/// # Errors
	/// [`AxError::AppExcluded`], [`AxError::SecureFieldBlocked`],
	/// [`AxError::AppNotFound`], or [`AxError::ElementStale`].
	pub fn focused_element(
		excluded: &[String],
	) -> Result<Option<(AxSnapshotRecord, AxElementRecord)>, AxError> {
		let meta = identify(None)?;
		guard(&meta, excluded)?;
		let app = app_element(meta.pid)?;
		let Some(focused) = ax_element_attr(&app, "AXFocusedUIElement") else {
			return Ok(None);
		};
		set_timeout(&focused);
		let chain = chain_up(&focused);
		if chain
			.iter()
			.any(|(_, f)| is_secure_field(&f.role, &f.subrole))
		{
			return Err(AxError::SecureFieldBlocked);
		}
		let cg = cg_windows();
		let built = build_element(&meta, &chain, None, &cg, None)?;
		let record = built.record;
		let snapshot_id = NEXT_SNAPSHOT_ID.fetch_add(1, Ordering::SeqCst);
		let snap = AxSnapshotRecord {
			snapshot_id,
			app_name: meta.app_name,
			bundle_id: meta.bundle_id,
			pid: meta.pid,
			app_id: meta.app_id,
			window_titles: Vec::new(),
			truncated: false,
			elements: vec![record.clone()],
		};
		Ok(Some((snap, record)))
	}

	/// Press element `#element_id` in the background via `AXPress` without
	/// moving the cursor or stealing focus.
	///
	/// # Errors
	/// Returns [`AxError`] if excluded, stale, mismatched, secure, disabled,
	/// `AXPress` fails, or a checkbox fails post-press toggle verification.
	pub fn ax_press(
		snapshot_id: u32,
		element_id: u32,
		token: &str,
		excluded: &[String],
	) -> Result<AxActionRecord, AxError> {
		let (handle, record) = commit_target(snapshot_id, element_id, token, excluded)?;
		let before_checkbox = if record.role == "AXCheckBox" {
			ax_attr(&handle, "AXValue")
		} else {
			None
		};
		let mut pressed = ax_perform(&handle, "AXPress");
		if !pressed {
			let actions = ax_actions(&handle);
			for fallback in ["AXConfirm", "AXOpen"] {
				if actions.iter().any(|a| a == fallback) && ax_perform(&handle, fallback) {
					pressed = true;
					break;
				}
			}
		}
		if !pressed {
			return Err(AxError::ActionFailed(format!(
				"element #{} ({}) did not accept AXPress",
				element_id, record.label
			)));
		}
		if let Some(before) = before_checkbox {
			let unchanged =
				|h: &CfRef| ax_attr(h, "AXValue").is_some_and(|after| before.equals(&after));
			if unchanged(&handle) {
				std::thread::sleep(VERIFY_SETTLE_DELAY);
				if unchanged(&handle) {
					return Err(AxError::VerifyFailed(format!(
						"checkbox #{} ({}) state did not change after AXPress",
						element_id, record.label
					)));
				}
			}
		}
		Ok(record)
	}

	/// Focus element `#element_id` in the background via `AXFocused`.
	///
	/// # Errors
	/// Returns [`AxError`] if excluded, stale, mismatched, secure, disabled,
	/// `AXFocused` is unsettable, or post-action readback confirms focus was
	/// not acquired.
	pub fn ax_focus(
		snapshot_id: u32,
		element_id: u32,
		token: &str,
		excluded: &[String],
	) -> Result<AxActionRecord, AxError> {
		let (handle, record) = commit_target(snapshot_id, element_id, token, excluded)?;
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
		if ax_bool(&handle, "AXFocused") == Some(false) {
			std::thread::sleep(VERIFY_SETTLE_DELAY);
			if ax_bool(&handle, "AXFocused") == Some(false) {
				return Err(AxError::VerifyFailed(format!(
					"element #{} ({}) did not gain AXFocused state (window may be occluded or \
					 non-focusable)",
					element_id, record.label
				)));
			}
		}
		Ok(record)
	}

	/// Set or append text into element `#element_id` in the background via
	/// `AXValue` without moving the cursor or stealing focus, and verify via
	/// post-write `AXValue` readback.
	///
	/// # Errors
	/// Returns [`AxError`] if excluded, stale, mismatched, secure, disabled,
	/// `AXValue` is unsettable, or readback shows the write did not take effect.
	pub fn ax_type(
		snapshot_id: u32,
		element_id: u32,
		text: &str,
		replace: bool,
		token: &str,
		excluded: &[String],
	) -> Result<AxActionRecord, AxError> {
		let (handle, record) = commit_target(snapshot_id, element_id, token, excluded)?;
		if !ax_is_settable(&handle, "AXValue") {
			return Err(AxError::ActionFailed(format!(
				"element #{} ({}) does not allow setting AXValue; use drive mode click+type if needed",
				element_id, record.label
			)));
		}
		if ax_is_settable(&handle, "AXFocused") {
			let _ = ax_set_bool_true(&handle, "AXFocused");
		}
		let before = ax_string(&handle, "AXValue");
		let final_text = if replace {
			text.to_string()
		} else {
			format!("{}{text}", before.as_deref().unwrap_or(""))
		};
		if !ax_set_string(&handle, "AXValue", &final_text) {
			return Err(AxError::ActionFailed(format!(
				"failed to write AXValue on element #{} ({})",
				element_id, record.label
			)));
		}
		let first_after = ax_string(&handle, "AXValue");
		if verify_ax_type_value(before.as_deref(), text, replace, first_after.as_deref()).is_err() {
			std::thread::sleep(VERIFY_SETTLE_DELAY);
			let second_after = ax_string(&handle, "AXValue");
			if let Err(reason) =
				verify_ax_type_value(before.as_deref(), text, replace, second_after.as_deref())
			{
				return Err(AxError::VerifyFailed(format!(
					"element #{} ({}): {reason}",
					element_id, record.label
				)));
			}
		}
		Ok(record)
	}
}

#[cfg(test)]
mod tests {
	use super::{
		AppIdentity, AppMeta, AxError, AxHistory, CgWindowInfo, HitClass, MAX_ELEMENT_LIMIT,
		MAX_HISTORY_APPS, MAX_SNAPSHOTS_PER_APP, StoredElement, StoredSnapshot, WindowCandidate,
		clamp_element_limit, classify_hit_test, element_sort_key, find_lsappinfo_list_match,
		find_lsappinfo_pid_by_exec_path, is_actionable_role, is_dialog_container, is_secure_field,
		match_window_id, sanitize_preview, select_window_candidate, topmost_window_at,
		verify_ax_type_value, verify_live_element_state,
	};

	#[test]
	fn classifies_hit_tests_per_p2_table() {
		assert_eq!(classify_hit_test(0, 3, Some("AXButton")), HitClass::Element);
		assert_eq!(classify_hit_test(0, 3, Some("AXStaticText")), HitClass::Element);
		assert_eq!(classify_hit_test(0, 3, Some("AXWebArea")), HitClass::Element);
		assert_eq!(classify_hit_test(0, 3, Some("AXWindow")), HitClass::Surface);
		assert_eq!(classify_hit_test(0, 3, Some("AXApplication")), HitClass::Surface);
		assert_eq!(classify_hit_test(0, 3, Some("")), HitClass::Unverifiable("ax_error"));
		assert_eq!(classify_hit_test(0, 499, Some("AXButton")), HitClass::Element);
		assert_eq!(classify_hit_test(0, 500, Some("AXButton")), HitClass::Unverifiable("timeout"));
		assert_eq!(classify_hit_test(0, 501, Some("AXWindow")), HitClass::Unverifiable("timeout"));
		assert_eq!(classify_hit_test(-25208, 10, None), HitClass::Surface);
		assert_eq!(classify_hit_test(-25208, 500, None), HitClass::Unverifiable("timeout"));
		assert_eq!(classify_hit_test(-25204, 10, None), HitClass::Unverifiable("no_response"));
		assert_eq!(classify_hit_test(-25204, 600, None), HitClass::Unverifiable("timeout"));
		assert_eq!(classify_hit_test(-25200, 10, None), HitClass::Unverifiable("ax_error"));
		assert_eq!(classify_hit_test(-25211, 10, None), HitClass::Unverifiable("ax_error"));
	}

	fn cgw(id: u32, pid: i32, alpha: f64, x: f64, y: f64, w: f64, h: f64) -> CgWindowInfo {
		CgWindowInfo { id, pid, alpha, x, y, width: w, height: h }
	}

	#[test]
	fn topmost_window_uses_logical_points_and_skips_transparent() {
		let wins = [
			cgw(1, 10, 0.0, 0.0, 0.0, 2000.0, 2000.0),
			cgw(2, 20, 1.0, 100.0, 100.0, 200.0, 100.0),
			cgw(3, 30, 1.0, -1440.0, 0.0, 1440.0, 900.0),
		];
		assert_eq!(topmost_window_at(&wins, 150.0, 150.0).map(|w| w.id), Some(2));
		assert_eq!(topmost_window_at(&wins, 300.0, 150.0), None);
		assert_eq!(topmost_window_at(&wins, -10.0, 5.0).map(|w| w.id), Some(3));
		assert_eq!(match_window_id(&wins, 20, (100.4, 99.6, 200.0, 100.0)), Some(2));
		assert_eq!(match_window_id(&wins, 21, (100.0, 100.0, 200.0, 100.0)), None);
		assert_eq!(match_window_id(&wins, 20, (103.0, 100.0, 200.0, 100.0)), None);
	}

	fn meta(pid: i32, app_id: &str) -> AppMeta {
		AppMeta {
			pid,
			app_name: format!("app{pid}"),
			bundle_id: Some(app_id.into()),
			exe_path: None,
			app_id: app_id.into(),
		}
	}

	fn snap(snapshot_id: u32, reference: Option<&str>) -> StoredSnapshot<()> {
		let record = super::AxElementRecord {
			id:            1,
			role:          "AXButton".into(),
			subrole:       None,
			title:         None,
			label:         None,
			placeholder:   None,
			identifier:    None,
			value_preview: None,
			enabled:       true,
			actionable:    true,
			in_dialog:     false,
			dialog_text:   None,
			x:             0.0,
			y:             0.0,
			width:         1.0,
			height:        1.0,
			reference:     reference.map(Into::into),
			selector:      None,
			token:         String::new(),
			window_id:     None,
			surface_only:  false,
		};
		StoredSnapshot {
			snapshot_id,
			truncated: false,
			window_titles: Vec::new(),
			elements: vec![StoredElement {
				record,
				handle: (),
				selector: None,
				name_hash: String::new(),
				window_title_hash: None,
			}],
		}
	}

	#[test]
	fn history_is_bounded_per_pid_and_across_apps() {
		let mut h = AxHistory::<()>::default();
		for id in 1..=6 {
			h.insert(meta(1, "com.a"), snap(id, Some("r1_a")), false);
		}
		assert!(h.element(1, 1).is_none() && h.element(2, 1).is_none());
		assert!(h.element(3, 1).is_some() && h.element(6, 1).is_some());
		assert_eq!(h.previous_inspected(1, 6), Some(5));
		assert_eq!(h.previous_inspected(1, 3), None);

		// Resolved snapshots use their own ring and never evict inspections.
		for id in 10..20 {
			h.insert(meta(1, "com.a"), snap(id, Some("r1_a")), true);
		}
		assert!(h.inspected(3).is_some());
		assert!(h.inspected(19).is_none() && h.element(19, 1).is_some());
		assert!(h.element(15, 1).is_none());
		assert_eq!(
			h.element_by_ref("r1_a", &[])
				.unwrap()
				.map(|(_, e)| e.record.id),
			Some(1)
		);
		assert_eq!(MAX_SNAPSHOTS_PER_APP, 4);

		for pid in 2..=(MAX_HISTORY_APPS as i32 + 1) {
			h.insert(meta(pid, &format!("com.p{pid}")), snap(100 + pid as u32, None), false);
		}
		assert!(h.element(6, 1).is_none(), "oldest app evicted");

		h.remove_pid(3);
		assert!(h.element(103, 1).is_none());

		// PID reuse by a different app drops the old app's snapshots.
		h.insert(meta(4, "com.other"), snap(200, None), false);
		assert!(h.element(104, 1).is_none() && h.element(200, 1).is_some());
	}

	fn el(id: u32, reference: &str, title: &str) -> StoredElement<()> {
		let mut e = snap(0, Some(reference)).elements.remove(0);
		e.record.id = id;
		e.record.title = Some(title.into());
		e
	}

	fn snap_of(snapshot_id: u32, elements: Vec<StoredElement<()>>) -> StoredSnapshot<()> {
		StoredSnapshot { elements, ..snap(snapshot_id, None) }
	}

	#[test]
	fn element_by_ref_rejects_duplicate_refs_in_selected_snapshot() {
		let mut h = AxHistory::<()>::default();
		h.insert(
			meta(1, "com.a"),
			snap_of(5, vec![el(1, "r1_dup", "Save"), el(2, "r1_dup", "Cancel"), el(3, "r1_ok", "Ok")]),
			false,
		);
		assert!(matches!(h.element_by_ref("r1_dup", &[]), Err(AxError::ElementAmbiguous(_))));
		assert_eq!(
			h.element_by_ref("r1_ok", &[])
				.unwrap()
				.map(|(_, e)| e.record.id),
			Some(3)
		);
		assert!(h.element_by_ref("r1_missing", &[]).unwrap().is_none());

		// A newer inspection with a unique match is the baseline.
		h.insert(meta(1, "com.a"), snap_of(6, vec![el(4, "r1_dup", "Save")]), false);
		assert_eq!(
			h.element_by_ref("r1_dup", &[])
				.unwrap()
				.map(|(_, e)| e.record.id),
			Some(4)
		);
	}

	#[test]
	fn element_by_ref_prefers_inspected_baseline_over_resolves() {
		let mut h = AxHistory::<()>::default();
		h.insert(meta(1, "com.a"), snap_of(5, vec![el(7, "r1_x", "Save")]), false);
		// Newer transient resolves (renamed or duplicated) must not shadow it.
		h.insert(meta(1, "com.a"), snap_of(9, vec![el(1, "r1_x", "Renamed")]), true);
		h.insert(meta(1, "com.a"), snap_of(10, vec![el(1, "r1_x", "A"), el(2, "r1_x", "B")]), true);
		let (_, e) = h.element_by_ref("r1_x", &[]).unwrap().unwrap();
		assert_eq!((e.record.id, e.record.title.as_deref()), (7, Some("Save")));

		// Resolve-only refs still resolve, with the same duplicate check.
		h.insert(meta(1, "com.a"), snap_of(11, vec![el(1, "r1_only", "Hit")]), true);
		assert_eq!(
			h.element_by_ref("r1_only", &[])
				.unwrap()
				.map(|(_, e)| e.record.id),
			Some(1)
		);
		h.insert(
			meta(1, "com.a"),
			snap_of(12, vec![el(1, "r1_only", "A"), el(2, "r1_only", "B")]),
			true,
		);
		assert!(matches!(h.element_by_ref("r1_only", &[]), Err(AxError::ElementAmbiguous(_))));

		// A changed policy takes precedence over ambiguity and evicts both rings.
		assert!(matches!(h.element_by_ref("r1_only", &["com.a".into()]), Err(AxError::AppExcluded)));
		assert!(h.element_by_ref("r1_x", &[]).unwrap().is_none());
		assert!(h.element_by_ref("r1_only", &[]).unwrap().is_none());
	}

	#[test]
	fn inspected_lookup_is_exact_id_not_previous() {
		let mut h = AxHistory::<()>::default();
		for id in 4..=6 {
			h.insert(meta(1, "com.a"), snap(id, Some("r1_a")), false);
		}
		h.insert(meta(1, "com.a"), snap(7, Some("r1_a")), true);
		assert_eq!(h.inspected(5).map(|(_, s)| s.snapshot_id), Some(5));
		assert_eq!(h.inspected(6).map(|(_, s)| s.snapshot_id), Some(6));
		assert!(h.inspected(7).is_none(), "resolve snapshots are not inspections");
		assert!(h.inspected(3).is_none());
		// diff_snapshots' implicit baseline is unchanged.
		assert_eq!(h.previous_inspected(1, 6), Some(5));
	}

	#[test]
	fn finds_lsappinfo_pid_by_exact_exec_path() {
		let sample = r#"
 1) "Tool" ASN:0x0-0x1:
    bundleID=[ NULL ]
    executable path="/usr/local/bin/tool"
    pid = 4242 type="Foreground" flavor=3
 2) "Other" ASN:0x0-0x2:
    executable path="/usr/local/bin/tool2"
    pid = 5151 type="Foreground" flavor=3
"#;
		assert_eq!(find_lsappinfo_pid_by_exec_path(sample, "/usr/local/bin/tool"), Some(4242));
		assert_eq!(find_lsappinfo_pid_by_exec_path(sample, "/usr/local/bin/tool2"), Some(5151));
		assert_eq!(find_lsappinfo_pid_by_exec_path(sample, "/usr/local/bin"), None);
	}

	#[test]
	fn new_error_codes_are_stable_and_excluded_carries_no_identity() {
		assert_eq!(AxError::ElementAmbiguous(String::new()).code(), "COMPUTER_ELEMENT_AMBIGUOUS");
		assert_eq!(AxError::TargetMismatch(String::new()).code(), "COMPUTER_TARGET_MISMATCH");
		assert_eq!(AxError::TargetUnverifiable("timeout").code(), "COMPUTER_TARGET_UNVERIFIABLE");
		assert_eq!(AxError::AppExcluded.code(), "COMPUTER_APP_EXCLUDED");
		assert!(
			AxError::TargetUnverifiable("timeout")
				.to_string()
				.contains("timeout")
		);
	}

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

	#[test]
	fn select_window_candidate_filters_by_title_contains_and_detects_ambiguity() {
		let wins = vec![
			WindowCandidate {
				pid:       100,
				window_id: 1,
				x:         0.0,
				y:         0.0,
				width:     800.0,
				height:    600.0,
				title:     Some("Inbox — Mail".into()),
			},
			WindowCandidate {
				pid:       100,
				window_id: 2,
				x:         100.0,
				y:         100.0,
				width:     600.0,
				height:    400.0,
				title:     Some("Draft:   Quarterly Report".into()),
			},
			WindowCandidate {
				pid:       100,
				window_id: 3,
				x:         200.0,
				y:         100.0,
				width:     600.0,
				height:    400.0,
				title:     None,
			},
		];

		// Empty list -> not found.
		assert_eq!(
			select_window_candidate(&[], None).unwrap_err().0,
			"COMPUTER_CAPTURE_TARGET_NOT_FOUND"
		);
		// Multiple windows without filter -> ambiguous.
		assert_eq!(select_window_candidate(&wins, None).unwrap_err().0, "COMPUTER_WINDOW_AMBIGUOUS");
		// Single window without filter -> succeeds even without a title.
		assert_eq!(select_window_candidate(&wins[2..], None).unwrap().window_id, 3);
		// Normalized case-insensitive substring match picks the exact window.
		assert_eq!(
			select_window_candidate(&wins, Some("  quarterly report "))
				.unwrap()
				.window_id,
			2
		);
		assert_eq!(
			select_window_candidate(&wins, Some("INBOX"))
				.unwrap()
				.window_id,
			1
		);
		// Non-matching filter -> not found (never silently returns windows[0]).
		assert_eq!(
			select_window_candidate(&wins, Some("Settings"))
				.unwrap_err()
				.0,
			"COMPUTER_CAPTURE_TARGET_NOT_FOUND"
		);
		// Filter matching multiple windows -> ambiguous.
		let dup = vec![
			WindowCandidate { title: Some("Report Q1".into()), ..wins[0].clone() },
			WindowCandidate { title: Some("Report Q2".into()), ..wins[1].clone() },
		];
		assert_eq!(
			select_window_candidate(&dup, Some("report")).unwrap_err().0,
			"COMPUTER_WINDOW_AMBIGUOUS"
		);
	}

	#[test]
	fn verify_ax_type_value_catches_silent_drop_duplication_and_allows_valid_writes() {
		// Exact replace and append succeed.
		assert!(verify_ax_type_value(Some("old"), "hello", true, Some("hello")).is_ok());
		assert!(verify_ax_type_value(Some("hello "), "world", false, Some("hello world")).is_ok());
		// Line-ending normalization and replace whitespace trimming succeed.
		assert!(verify_ax_type_value(Some(""), "a\r\nb", true, Some("a\nb")).is_ok());
		assert!(verify_ax_type_value(Some(""), " query ", true, Some("query")).is_ok());
		// Write-only control (before and after both unreadable) does not false-fail.
		assert!(verify_ax_type_value(None, "hello", true, None).is_ok());
		// Clearing field to empty succeeds even when AXValue returns None.
		assert!(verify_ax_type_value(Some("old"), "", true, None).is_ok());

		// Silent drop (unchanged AXValue) fails with diagnostic message (no raw text
		// leaked).
		let unchanged =
			verify_ax_type_value(Some("old"), "secret-value", true, Some("old")).unwrap_err();
		assert!(unchanged.contains("unchanged"));
		assert!(!unchanged.contains("secret-value"));

		// Duplicated write fails and reports duplication without echoing the secret.
		let dup = verify_ax_type_value(Some(""), "hello", true, Some("hellohello")).unwrap_err();
		assert!(dup.contains("duplicated"));
		assert!(!dup.contains("hello"));

		// Append silent drop fails.
		let append_drop = verify_ax_type_value(Some("abc"), "def", false, Some("abc")).unwrap_err();
		assert!(append_drop.contains("unchanged"));

		// Unreadable after previously readable non-empty write fails.
		let unreadable = verify_ax_type_value(Some("old"), "new", true, None).unwrap_err();
		assert!(unreadable.contains("unreadable"));

		// Verify error code mapping.
		assert_eq!(AxError::VerifyFailed("test".into()).code(), "COMPUTER_VERIFY_FAILED");
	}
}
