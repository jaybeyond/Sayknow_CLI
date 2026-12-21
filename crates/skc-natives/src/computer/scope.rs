//! Process-global single-monitor display scope state and pure geometry rules (⑪
//! M2–M4, R4, R5, R8, R9).
//!
//! All pure verdict functions live here and have zero OS dependencies so they
//! are exhaustively unit-testable without a display or TCC permissions.

use std::sync::LazyLock;

use parking_lot::Mutex;

use crate::computer::display::{DisplayInfo, list_displays};

/// Fixed content-free error messages (R5: 1-bit out-of-scope, zero leaked
/// facts).
pub const ERR_OUT_OF_SCOPE: &str =
	"COMPUTER_OUT_OF_SCOPE: Target is outside the active display scope.";
pub const ERR_SCOPE_LOST: &str =
	"COMPUTER_DISPLAY_SCOPE_LOST: Scoped display is no longer connected.";
pub const ERR_SUSPENDED: &str = "COMPUTER_SUSPENDED: Supervisor is suspended.";
pub const ERR_SUPERVISOR_NOT_LIVE: &str =
	"COMPUTER_SUPERVISOR_NOT_LIVE: Kill-switch listener is not live.";

/// Axis-aligned rectangle in CoreGraphics global logical points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
}

impl Rect {
	#[must_use]
	pub const fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
		Self { x, y, width, height }
	}

	#[must_use]
	pub fn is_valid(&self) -> bool {
		self.x.is_finite()
			&& self.y.is_finite()
			&& self.width.is_finite()
			&& self.height.is_finite()
			&& self.width > 0.0
			&& self.height > 0.0
	}

	#[must_use]
	pub fn center(&self) -> (f64, f64) {
		(self.x + self.width / 2.0, self.y + self.height / 2.0)
	}

	#[must_use]
	pub fn contains_point(&self, px: f64, py: f64) -> bool {
		self.is_valid()
			&& px.is_finite()
			&& py.is_finite()
			&& px >= self.x
			&& px < self.x + self.width
			&& py >= self.y
			&& py < self.y + self.height
	}

	#[must_use]
	pub fn intersection_area(&self, other: &Self) -> f64 {
		if !self.is_valid() || !other.is_valid() {
			return 0.0;
		}
		let x0 = self.x.max(other.x);
		let y0 = self.y.max(other.y);
		let x1 = (self.x + self.width).min(other.x + other.width);
		let y1 = (self.y + self.height).min(other.y + other.height);
		if x1 <= x0 || y1 <= y0 {
			0.0
		} else {
			(x1 - x0) * (y1 - y0)
		}
	}
}

/// Minimal display geometry used by pure scope verdict functions.
#[derive(Debug, Clone, PartialEq)]
pub struct DisplayGeometry {
	pub uuid:       String,
	pub display_id: u32,
	pub bounds:     Rect,
}

impl From<&DisplayInfo> for DisplayGeometry {
	fn from(d: &DisplayInfo) -> Self {
		Self {
			uuid:       d.uuid.clone(),
			display_id: d.display_id,
			bounds:     Rect::new(d.origin_x, d.origin_y, d.width_pt, d.height_pt),
		}
	}
}

/// Process-global display scope state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScopeSnapshot {
	None,
	Active { uuid: String, epoch: u64, generation: u64 },
	Lost { uuid: String, generation: u64 },
}

impl ScopeSnapshot {
	#[must_use]
	pub const fn status_str(&self) -> &'static str {
		match self {
			Self::None => "none",
			Self::Active { .. } => "active",
			Self::Lost { .. } => "lost",
		}
	}

	#[must_use]
	pub const fn uuid(&self) -> Option<&str> {
		match self {
			Self::None => None,
			Self::Active { uuid, .. } | Self::Lost { uuid, .. } => Some(uuid.as_str()),
		}
	}

	#[must_use]
	pub const fn generation(&self) -> u64 {
		match self {
			Self::None => 0,
			Self::Active { generation, .. } | Self::Lost { generation, .. } => *generation,
		}
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeError {
	OutOfScope,
	ScopeLost,
}

impl ScopeError {
	#[must_use]
	pub const fn code(self) -> &'static str {
		match self {
			Self::OutOfScope => "COMPUTER_OUT_OF_SCOPE",
			Self::ScopeLost => "COMPUTER_DISPLAY_SCOPE_LOST",
		}
	}

	#[must_use]
	pub const fn message(self) -> &'static str {
		match self {
			Self::OutOfScope => ERR_OUT_OF_SCOPE,
			Self::ScopeLost => ERR_SCOPE_LOST,
		}
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserGateError {
	Suspended,
	SupervisorNotLive,
	ScopeLost,
	OutOfScope,
}

impl BrowserGateError {
	#[must_use]
	pub const fn code(self) -> &'static str {
		match self {
			Self::Suspended => "COMPUTER_SUSPENDED",
			Self::SupervisorNotLive => "COMPUTER_SUPERVISOR_NOT_LIVE",
			Self::ScopeLost => "COMPUTER_DISPLAY_SCOPE_LOST",
			Self::OutOfScope => "COMPUTER_OUT_OF_SCOPE",
		}
	}

	#[must_use]
	pub const fn message(self) -> &'static str {
		match self {
			Self::Suspended => ERR_SUSPENDED,
			Self::SupervisorNotLive => ERR_SUPERVISOR_NOT_LIVE,
			Self::ScopeLost => ERR_SCOPE_LOST,
			Self::OutOfScope => ERR_OUT_OF_SCOPE,
		}
	}
}

/// Target kind for `open_verdict` (R4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenKind {
	App,
	Folder,
	Link,
}

/// Pure rule **W(window)** (M3).
///
/// A window belongs to `target_uuid` iff `target_uuid` has the strictly largest
/// positive intersection area with `win`; on an exact area tie, iff
/// `target_uuid` uniquely contains `win`'s center; otherwise `false` (fail
/// closed).
#[must_use]
pub fn window_in_scope(win: Rect, displays: &[DisplayGeometry], target_uuid: &str) -> bool {
	if !win.is_valid() || displays.is_empty() {
		return false;
	}
	let mut max_area = 0.0_f64;
	let mut winners: Vec<&DisplayGeometry> = Vec::new();
	for d in displays {
		let area = win.intersection_area(&d.bounds);
		if area <= 0.0 {
			continue;
		}
		if area > max_area + 1e-6 {
			max_area = area;
			winners.clear();
			winners.push(d);
		} else if (area - max_area).abs() <= 1e-6 {
			winners.push(d);
		}
	}
	if winners.is_empty() {
		return false;
	}
	if winners.len() == 1 {
		return winners[0].uuid == target_uuid;
	}
	// Tie-break by window center; still tied -> fail closed.
	let (cx, cy) = win.center();
	let center_matches: Vec<&DisplayGeometry> = winners
		.into_iter()
		.filter(|d| d.bounds.contains_point(cx, cy))
		.collect();
	center_matches.len() == 1 && center_matches[0].uuid == target_uuid
}

/// Pure rule **E(element)** (M3).
///
/// If `window` is present, `window_in_scope` must hold AND the element center
/// must lie inside `target_uuid`; if `window` is absent (e.g. menu bar), only
/// the element center is checked.
#[must_use]
pub fn element_in_scope(
	elem: Rect,
	window: Option<Rect>,
	displays: &[DisplayGeometry],
	target_uuid: &str,
) -> bool {
	if !elem.is_valid() {
		return false;
	}
	if let Some(win) = window
		&& !window_in_scope(win, displays, target_uuid)
	{
		return false;
	}
	let Some(target) = displays.iter().find(|d| d.uuid == target_uuid) else {
		return false;
	};
	let (cx, cy) = elem.center();
	target.bounds.contains_point(cx, cy)
}

/// Shared PID-level verdict used by both `browserGate` (R3-3) and
/// `open_verdict` (R4).
pub fn pid_windows_verdict(
	windows: &[Rect],
	displays: &[DisplayGeometry],
	scope: &ScopeSnapshot,
) -> Result<(), ScopeError> {
	match scope {
		ScopeSnapshot::None => Ok(()),
		ScopeSnapshot::Lost { .. } => Err(ScopeError::ScopeLost),
		ScopeSnapshot::Active { uuid, .. } => {
			if windows.is_empty() {
				return Err(ScopeError::OutOfScope);
			}
			if windows.iter().all(|w| window_in_scope(*w, displays, uuid)) {
				Ok(())
			} else {
				Err(ScopeError::OutOfScope)
			}
		},
	}
}

/// Pure `open` verdict (R4, criterion 37).
pub fn open_verdict(
	kind: OpenKind,
	running: bool,
	windows: &[Rect],
	displays: &[DisplayGeometry],
	scope: &ScopeSnapshot,
) -> Result<(), ScopeError> {
	match scope {
		ScopeSnapshot::None => Ok(()),
		ScopeSnapshot::Lost { .. } => Err(ScopeError::ScopeLost),
		ScopeSnapshot::Active { .. } => match kind {
			OpenKind::Link | OpenKind::Folder => Err(ScopeError::OutOfScope),
			OpenKind::App => {
				if !running {
					return Err(ScopeError::OutOfScope);
				}
				pid_windows_verdict(windows, displays, scope)
			},
		},
	}
}

/// Pure `browserGate` verdict (R8, R9, criterion 49).
///
/// Steps 2–6:
/// 2. `suspended` -> `Suspended`
/// 3. `!listener_live && strict_listener` -> `SupervisorNotLive`
/// 4. `Lost` -> `ScopeLost`
/// 5. `Active`: `!registered` -> `OutOfScope`, else `pid_windows_verdict`
/// 6. `Ok(())`
#[allow(
	clippy::fn_params_excessive_bools,
	reason = "direct pure truth-table encoding of the R9 browserGate matrix"
)]
pub fn browser_gate_verdict(
	suspended: bool,
	listener_live: bool,
	strict_listener: bool,
	scope: &ScopeSnapshot,
	registered: bool,
	windows: &[Rect],
	displays: &[DisplayGeometry],
) -> Result<(), BrowserGateError> {
	if suspended {
		return Err(BrowserGateError::Suspended);
	}
	if !listener_live && strict_listener {
		return Err(BrowserGateError::SupervisorNotLive);
	}
	match scope {
		ScopeSnapshot::None => Ok(()),
		ScopeSnapshot::Lost { .. } => Err(BrowserGateError::ScopeLost),
		ScopeSnapshot::Active { .. } => {
			if !registered {
				return Err(BrowserGateError::OutOfScope);
			}
			pid_windows_verdict(windows, displays, scope).map_err(|e| match e {
				ScopeError::OutOfScope => BrowserGateError::OutOfScope,
				ScopeError::ScopeLost => BrowserGateError::ScopeLost,
			})
		},
	}
}

struct GlobalScope {
	state:      ScopeSnapshot,
	generation: u64,
	set_by:     Option<String>,
}

static SCOPE: LazyLock<Mutex<GlobalScope>> = LazyLock::new(|| {
	Mutex::new(GlobalScope { state: ScopeSnapshot::None, generation: 0, set_by: None })
});

/// Whether a display scope is currently active or lost (used for mutual
/// exclusion with virtual display isolation).
#[must_use]
pub fn is_active_or_lost() -> bool {
	!matches!(SCOPE.lock().state, ScopeSnapshot::None)
}

/// Current display scope snapshot, refreshed against live CoreGraphics displays
/// so hot-plug disconnect transitions to `Lost` and reconnect recovers to
/// `Active`.
#[must_use]
pub fn refresh_and_get() -> (ScopeSnapshot, Option<DisplayInfo>, Vec<DisplayInfo>) {
	let displays = list_displays();
	let mut guard = SCOPE.lock();
	match guard.state.clone() {
		ScopeSnapshot::None => (ScopeSnapshot::None, None, displays),
		ScopeSnapshot::Active { uuid, generation, .. } | ScopeSnapshot::Lost { uuid, generation } => {
			if let Some(found) = displays.iter().find(|d| d.uuid == uuid).cloned() {
				let epoch = found.epoch();
				let next = ScopeSnapshot::Active { uuid, epoch, generation };
				guard.state = next.clone();
				(next, Some(found), displays)
			} else {
				let next = ScopeSnapshot::Lost { uuid, generation };
				guard.state = next.clone();
				(next, None, displays)
			}
		},
	}
}

/// Set or clear the process-global display scope. Returns the new snapshot.
///
/// Pass `uuid = None` to clear scope back to `None`.
pub fn set_scope(
	uuid: Option<String>,
	owner: Option<String>,
) -> Result<(ScopeSnapshot, Option<DisplayInfo>), (&'static str, String)> {
	let displays = list_displays();
	let mut guard = SCOPE.lock();
	guard.generation = guard.generation.saturating_add(1);
	let generation = guard.generation;

	match uuid {
		None => {
			guard.state = ScopeSnapshot::None;
			guard.set_by = owner;
			Ok((ScopeSnapshot::None, None))
		},
		Some(target_uuid) => {
			let Some(found) = displays.iter().find(|d| d.uuid == target_uuid).cloned() else {
				return Err((
					"COMPUTER_DISPLAY_NOT_FOUND",
					format!("no online display matches uuid '{target_uuid}'"),
				));
			};
			let next =
				ScopeSnapshot::Active { uuid: found.uuid.clone(), epoch: found.epoch(), generation };
			guard.state = next.clone();
			guard.set_by = owner;
			Ok((next, Some(found)))
		},
	}
}

/// Active display info: scoped display if active, `Err(ScopeLost)` if lost,
/// or main display if scope is `None`.
pub fn active_display_info() -> Result<DisplayInfo, ScopeError> {
	let (snap, scoped, displays) = refresh_and_get();
	match snap {
		ScopeSnapshot::Lost { .. } => Err(ScopeError::ScopeLost),
		ScopeSnapshot::Active { .. } => scoped.ok_or(ScopeError::ScopeLost),
		ScopeSnapshot::None => displays
			.iter()
			.find(|d| d.main)
			.or_else(|| displays.first())
			.cloned()
			.ok_or(ScopeError::ScopeLost),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn two_displays() -> Vec<DisplayGeometry> {
		vec![
			DisplayGeometry {
				uuid:       "left".into(),
				display_id: 1,
				bounds:     Rect::new(-1920.0, 0.0, 1920.0, 1080.0),
			},
			DisplayGeometry {
				uuid:       "main".into(),
				display_id: 2,
				bounds:     Rect::new(0.0, 0.0, 1728.0, 1117.0),
			},
		]
	}

	#[test]
	fn window_and_element_rules_handle_straddling_and_ties() {
		let displays = two_displays();
		// Mostly on left (-100..20 => 100pt on left, 20pt on main).
		let mostly_left = Rect::new(-100.0, 100.0, 120.0, 200.0);
		assert!(window_in_scope(mostly_left, &displays, "left"));
		assert!(!window_in_scope(mostly_left, &displays, "main"));

		// Exact 50/50 tie across x=0: center is at x=0 (which belongs to main [0,
		// 1728)).
		let exact_tie = Rect::new(-100.0, 100.0, 200.0, 200.0);
		assert!(!window_in_scope(exact_tie, &displays, "left"));
		assert!(window_in_scope(exact_tie, &displays, "main"));

		// Element inside mostly_left window but positioned on main side is rejected for
		// left.
		let elem_on_main = Rect::new(2.0, 150.0, 16.0, 16.0);
		assert!(!element_in_scope(elem_on_main, Some(mostly_left), &displays, "left"));
		let elem_on_left = Rect::new(-80.0, 150.0, 16.0, 16.0);
		assert!(element_in_scope(elem_on_left, Some(mostly_left), &displays, "left"));
	}

	#[test]
	fn open_verdict_matches_r4_six_row_table() {
		let displays = two_displays();
		let in_left = vec![Rect::new(-500.0, 100.0, 400.0, 300.0)];
		let in_main = vec![Rect::new(100.0, 100.0, 400.0, 300.0)];
		let mixed = vec![in_left[0], in_main[0]];

		let none = ScopeSnapshot::None;
		let lost = ScopeSnapshot::Lost { uuid: "left".into(), generation: 1 };
		let active =
			ScopeSnapshot::Active { uuid: "left".into(), epoch: 1, generation: 1 };

		// Row 1: none -> always Ok
		assert_eq!(open_verdict(OpenKind::Link, false, &[], &displays, &none), Ok(()));
		assert_eq!(open_verdict(OpenKind::App, false, &[], &displays, &none), Ok(()));

		// Row 2: lost -> always ScopeLost
		assert_eq!(
			open_verdict(OpenKind::App, true, &in_left, &displays, &lost),
			Err(ScopeError::ScopeLost)
		);

		// Row 3: active + link/folder -> OutOfScope
		assert_eq!(
			open_verdict(OpenKind::Link, false, &[], &displays, &active),
			Err(ScopeError::OutOfScope)
		);
		assert_eq!(
			open_verdict(OpenKind::Folder, false, &[], &displays, &active),
			Err(ScopeError::OutOfScope)
		);

		// Row 4: active + app not running -> OutOfScope
		assert_eq!(
			open_verdict(OpenKind::App, false, &[], &displays, &active),
			Err(ScopeError::OutOfScope)
		);

		// Row 5: active + app running, 0 windows or some outside -> OutOfScope
		assert_eq!(
			open_verdict(OpenKind::App, true, &[], &displays, &active),
			Err(ScopeError::OutOfScope)
		);
		assert_eq!(
			open_verdict(OpenKind::App, true, &mixed, &displays, &active),
			Err(ScopeError::OutOfScope)
		);

		// Row 6: active + app running, >=1 window and all inside -> Ok
		assert_eq!(open_verdict(OpenKind::App, true, &in_left, &displays, &active), Ok(()));
	}

	#[test]
	fn browser_gate_verdict_matches_r9_matrix() {
		let displays = two_displays();
		let in_left = vec![Rect::new(-500.0, 100.0, 400.0, 300.0)];
		let in_main = vec![Rect::new(100.0, 100.0, 400.0, 300.0)];
		let mixed = vec![in_left[0], in_main[0]];

		let none = ScopeSnapshot::None;
		let lost = ScopeSnapshot::Lost { uuid: "left".into(), generation: 1 };
		let active =
			ScopeSnapshot::Active { uuid: "left".into(), epoch: 1, generation: 1 };

		// Suspended always wins regardless of listener or scope.
		assert_eq!(
			browser_gate_verdict(true, false, false, &none, false, &[], &displays),
			Err(BrowserGateError::Suspended)
		);
		// Dead listener: (a) strict=false passes; (b) strict=true returns
		// SupervisorNotLive.
		assert_eq!(browser_gate_verdict(false, false, false, &none, false, &[], &displays), Ok(()));
		assert_eq!(
			browser_gate_verdict(false, false, true, &none, false, &[], &displays),
			Err(BrowserGateError::SupervisorNotLive)
		);
		// Lost scope.
		assert_eq!(
			browser_gate_verdict(false, true, true, &lost, true, &in_left, &displays),
			Err(BrowserGateError::ScopeLost)
		);
		// Active scope: unregistered (connected) -> OutOfScope.
		assert_eq!(
			browser_gate_verdict(false, true, true, &active, false, &in_left, &displays),
			Err(BrowserGateError::OutOfScope)
		);
		// Active scope: registered with 0 windows / mixed -> OutOfScope; all inside ->
		// Ok.
		assert_eq!(
			browser_gate_verdict(false, true, true, &active, true, &[], &displays),
			Err(BrowserGateError::OutOfScope)
		);
		assert_eq!(
			browser_gate_verdict(false, true, true, &active, true, &mixed, &displays),
			Err(BrowserGateError::OutOfScope)
		);
		assert_eq!(
			browser_gate_verdict(false, true, true, &active, true, &in_left, &displays),
			Ok(())
		);
	}

	#[test]
	fn out_of_scope_and_lost_messages_leak_zero_facts_across_1000_layouts() {
		let displays = two_displays();
		let active =
			ScopeSnapshot::Active { uuid: "left".into(), epoch: 1, generation: 1 };
		let lost = ScopeSnapshot::Lost { uuid: "left".into(), generation: 1 };
		for i in 0..1000 {
			let secret_title = format!("SecretDoc-{i}");
			let secret_app = format!("com.secret.app{i}");
			let secret_pid = format!("{}", 40000 + i);
			let win = Rect::new(10.0 + f64::from(i % 500), 20.0, 300.0, 200.0);
			let err1 = pid_windows_verdict(&[win], &displays, &active).unwrap_err();
			let err2 = pid_windows_verdict(&[win], &displays, &lost).unwrap_err();
			for msg in [err1.message(), err2.message()] {
				assert!(msg == ERR_OUT_OF_SCOPE || msg == ERR_SCOPE_LOST);
				assert!(!msg.contains(&secret_title));
				assert!(!msg.contains(&secret_app));
				assert!(!msg.contains(&secret_pid));
			}
		}
	}
}
