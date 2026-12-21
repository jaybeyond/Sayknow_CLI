//! Structural AX selectors, stable `r1_` refs, verification tokens, and the
//! single selector resolver shared by ref actions, `expect`, waits, and replay.
//!
//! Pure logic only: platform code adapts live AX handles through [`AxNode`].
//! Names, values, and coordinates never enter a selector or ref.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::AxError;

/// Selector schema version.
pub const SELECTOR_VERSION: u32 = 1;
/// Identifiers longer than this are ignored (the step falls back to ordinal).
pub const MAX_IDENTIFIER_CHARS: usize = 256;
/// Upper bound on nodes visited while resolving one selector.
pub const MAX_RESOLVE_NODES: usize = 4_000;
/// Upper bound on simultaneously matching branches during descent.
pub const MAX_RESOLVE_FRONTIER: usize = 64;

/// One path step under a parent: `role` plus `identifier` or sibling ordinal.
/// Fields are declared alphabetically so serde output is canonical JSON.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AxStep {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub identifier: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub ordinal:    Option<u32>,
	pub role:       String,
}

/// Window key. Windows never carry an ordinal (AX window order is z-order).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AxWindowKey {
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub identifier: Option<String>,
	pub role:       String,
	pub subrole:    String,
}

/// Structural selector: the only element identity. Field order is
/// alphabetical so `serde_json::to_string` is the canonical form.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AxSelector {
	pub app:    String,
	pub key:    AxStep,
	pub path:   Vec<AxStep>,
	pub v:      u32,
	pub window: AxWindowKey,
}

impl AxSelector {
	/// Canonical JSON (compact, alphabetical keys, absent options omitted).
	#[must_use]
	pub fn canonical_json(&self) -> String {
		serde_json::to_string(self).unwrap_or_default()
	}

	/// Stable ref: `r1_` + first 16 base32 chars of SHA-256(canonical JSON).
	#[must_use]
	pub fn reference(&self) -> String {
		format!("r1_{}", short_hash(&self.canonical_json()))
	}

	/// Parse and validate a selector passed in canonical JSON (replay).
	///
	/// # Errors
	/// [`AxError::ElementStale`] when the JSON is malformed or violates the
	/// selector schema.
	pub fn parse(json: &str) -> Result<Self, AxError> {
		let sel: Self = serde_json::from_str(json)
			.map_err(|_| AxError::ElementStale("invalid selector JSON".into()))?;
		let step_ok =
			|s: &AxStep| !s.role.is_empty() && (s.identifier.is_some() != s.ordinal.is_some());
		if sel.v != SELECTOR_VERSION
			|| sel.app.is_empty()
			|| sel.app.starts_with("pid:")
			|| sel.window.role.is_empty()
			|| !step_ok(&sel.key)
			|| !sel.path.iter().all(step_ok)
		{
			return Err(AxError::ElementStale("unsupported selector".into()));
		}
		Ok(sel)
	}
}

/// Whether `reference` is selector JSON rather than an `r1_` ref.
#[must_use]
pub fn is_selector_json(reference: &str) -> bool {
	reference.trim_start().starts_with('{')
}

/// Stable application identity used in selectors and exclusion:
/// bundle id, else `exe:<path>`, else `pid:<pid>` (pid ids never get refs).
#[must_use]
pub fn app_id_for(bundle_id: Option<&str>, exe_path: Option<&str>, pid: i32) -> String {
	match (bundle_id.filter(|b| !b.is_empty()), exe_path.filter(|p| !p.is_empty())) {
		(Some(b), _) => b.to_string(),
		(None, Some(p)) => format!("exe:{p}"),
		(None, None) => format!("pid:{pid}"),
	}
}

/// Whether refs/selectors may be issued for `app_id`.
#[must_use]
pub fn app_id_issues_refs(app_id: &str) -> bool {
	!app_id.is_empty() && !app_id.starts_with("pid:")
}

/// Exclusion verdict for one app identity, evaluated before any AX
/// read/write of that app.
///
/// Entries are bundle ids (prefix-matched on `.` so
/// helpers like `com.vendor.app.helper` are covered) or `exe:<path>`.
///
/// Fail-closed: a non-empty policy with no bundle id for an executable that
/// lives inside an `.app` bundle (or no executable path at all) is denied.
///
/// # Errors
/// [`AxError::AppExcluded`] when excluded or unverifiable.
pub fn check_app_exclusion(
	bundle_id: Option<&str>,
	exe_path: Option<&str>,
	excluded: &[String],
) -> Result<(), AxError> {
	let entries: Vec<&str> = excluded
		.iter()
		.map(|e| e.trim())
		.filter(|e| !e.is_empty())
		.collect();
	if entries.is_empty() {
		return Ok(());
	}
	let bundle = bundle_id.map(str::trim).filter(|b| !b.is_empty());
	let exe = exe_path.map(str::trim).filter(|p| !p.is_empty());
	for entry in &entries {
		if let Some(path) = entry.strip_prefix("exe:") {
			if exe == Some(path) {
				return Err(AxError::AppExcluded);
			}
			continue;
		}
		if let Some(b) = bundle {
			let (b_l, e_l) = (b.to_ascii_lowercase(), entry.to_ascii_lowercase());
			if b_l == e_l
				|| b_l
					.strip_prefix(&e_l)
					.is_some_and(|rest| rest.starts_with('.'))
			{
				return Err(AxError::AppExcluded);
			}
		}
	}
	if bundle.is_none() && exe.is_none_or(|p| p.contains(".app/")) {
		return Err(AxError::AppExcluded);
	}
	Ok(())
}

/// First 16 lowercase base32 chars (80 bits) of SHA-256(`input`).
#[must_use]
pub fn short_hash(input: &str) -> String {
	let digest = Sha256::digest(input.as_bytes());
	base32_lower(&digest[..10])
}

fn base32_lower(bytes: &[u8]) -> String {
	const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
	let mut out = String::with_capacity(bytes.len() * 8 / 5 + 1);
	let (mut buf, mut bits) = (0u32, 0u32);
	for &b in bytes {
		buf = (buf << 8) | u32::from(b);
		bits += 8;
		while bits >= 5 {
			bits -= 5;
			out.push(char::from(ALPHABET[((buf >> bits) & 31) as usize]));
		}
	}
	if bits > 0 {
		out.push(char::from(ALPHABET[((buf << (5 - bits)) & 31) as usize]));
	}
	out
}

fn normalize_name(raw: &str) -> String {
	raw.split_whitespace()
		.collect::<Vec<_>>()
		.join(" ")
		.to_lowercase()
}

/// Verification hash of an element's accessible name (title, label,
/// placeholder; whitespace-collapsed, case-folded).
#[must_use]
pub fn name_hash(title: Option<&str>, label: Option<&str>, placeholder: Option<&str>) -> String {
	let joined = [title, label, placeholder]
		.iter()
		.map(|p| normalize_name(p.unwrap_or("")))
		.collect::<Vec<_>>()
		.join("\u{1f}");
	short_hash(&joined)
}

/// Verification hash of a window title.
#[must_use]
pub fn window_title_hash(title: Option<&str>) -> String {
	short_hash(&normalize_name(title.unwrap_or("")))
}

/// Commit token: selector identity + role + subrole + name hash + secure +
/// dialog text hash.
///
/// Frames are deliberately excluded so a coordinate
/// hit-test at the same point yields the same token only for the same target.
///
/// `identity` is the ref when a selector exists, otherwise a weaker
/// app-scoped key (see [`fallback_identity`]).
#[must_use]
pub fn element_token(
	identity: &str,
	role: &str,
	subrole: Option<&str>,
	name_hash: &str,
	secure: bool,
	dialog_text: Option<&str>,
) -> String {
	let dialog = dialog_text.map(normalize_name).unwrap_or_default();
	let material = [
		identity,
		role,
		subrole.unwrap_or(""),
		name_hash,
		if secure { "1" } else { "0" },
		&short_hash(&dialog),
	]
	.join("\u{1f}");
	format!("t1_{}", short_hash(&material))
}

/// Token identity for elements without a selector.
// ponytail: selector-less elements (no bundle id/exe path, or outside any
// window) share one identity per app, so tokens only separate them by
// role/name/dialog; issue selectors for menu-bar paths if that matters.
#[must_use]
pub fn fallback_identity(app_id: &str) -> String {
	format!("nosel:{app_id}")
}

/// Token identity for window/app-level (unsupported surface) contexts.
#[must_use]
pub fn surface_identity(app_id: &str, window_id: Option<u32>) -> String {
	format!("surface:{app_id}:{}", window_id.map_or_else(String::new, |w| w.to_string()))
}

/// Raw structural facts about one child, read before stepping into it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildFacts {
	pub role:       String,
	pub subrole:    String,
	pub identifier: Option<String>,
}

/// Compute path steps for a parent's children in AX order. Secure fields and
/// role-less nodes get `None` (never addressable) and do not consume ordinals.
#[must_use]
pub fn child_steps(children: &[ChildFacts]) -> Vec<Option<AxStep>> {
	let mut ordinals: HashMap<&str, u32> = HashMap::new();
	children
		.iter()
		.map(|c| {
			if c.role.is_empty() || super::is_secure_field(&c.role, &c.subrole) {
				return None;
			}
			let slot = ordinals.entry(c.role.as_str()).or_insert(0);
			let ordinal = *slot;
			*slot += 1;
			let identifier = c
				.identifier
				.as_deref()
				.filter(|i| !i.is_empty() && i.chars().count() <= MAX_IDENTIFIER_CHARS)
				.map(str::to_string);
			Some(if identifier.is_some() {
				AxStep { identifier, ordinal: None, role: c.role.clone() }
			} else {
				AxStep { identifier: None, ordinal: Some(ordinal), role: c.role.clone() }
			})
		})
		.collect()
}

/// Window key from raw window facts.
#[must_use]
pub fn window_key(facts: &ChildFacts) -> AxWindowKey {
	AxWindowKey {
		identifier: facts
			.identifier
			.as_deref()
			.filter(|i| !i.is_empty() && i.chars().count() <= MAX_IDENTIFIER_CHARS)
			.map(str::to_string),
		role:       facts.role.clone(),
		subrole:    facts.subrole.clone(),
	}
}

/// Live AX tree adapter consumed by [`resolve_selector`].
pub trait AxNode: Sized {
	fn facts(&self) -> ChildFacts;
	fn children(&self) -> Vec<Self>;
	/// Raw (unsanitized) window title, for window disambiguation.
	fn title(&self) -> Option<String>;
	/// [`name_hash`] of the live element.
	fn live_name_hash(&self) -> String;
}

/// Expected verification fields (absent for replayed selectors).
#[derive(Debug, Clone, Copy, Default)]
pub struct ResolveExpect<'a> {
	pub window_title_hash: Option<&'a str>,
	pub name_hash:         Option<&'a str>,
}

/// Resolve `selector` against live top-level `windows` (K4 resolver).
///
/// 1. Window by role/subrole/identifier; ties broken by title hash.
/// 2. Descend the path; identifier duplicates fan out (bounded).
/// 3. Ties at the key are narrowed by expected name hash.
/// 4. A single live match whose name hash differs is a mismatch.
///
/// Returns the matched node and its window.
///
/// # Errors
/// [`AxError::ElementStale`] (0 matches), [`AxError::ElementAmbiguous`]
/// (>1), [`AxError::TargetMismatch`] (name changed).
pub fn resolve_selector<N: AxNode + Clone>(
	windows: Vec<N>,
	selector: &AxSelector,
	expect: ResolveExpect<'_>,
) -> Result<(N, N), AxError> {
	let mut wins: Vec<N> = windows
		.into_iter()
		.filter(|w| window_key(&w.facts()) == selector.window)
		.collect();
	if wins.len() > 1
		&& let Some(expected) = expect.window_title_hash
	{
		wins.retain(|w| window_title_hash(w.title().as_deref()) == expected);
	}
	let window = match wins.len() {
		0 => return Err(AxError::ElementStale("selector window not found".into())),
		1 => wins.remove(0),
		_ => return Err(AxError::ElementAmbiguous("selector matches multiple windows".into())),
	};

	let mut frontier = vec![window.clone()];
	let mut visited = 0usize;
	for step in selector.path.iter().chain(std::iter::once(&selector.key)) {
		let mut next = Vec::new();
		for node in &frontier {
			let children = node.children();
			visited += children.len();
			if visited > MAX_RESOLVE_NODES {
				return Err(AxError::ElementStale("selector resolution exceeded node budget".into()));
			}
			let facts: Vec<ChildFacts> = children.iter().map(AxNode::facts).collect();
			for (child, child_step) in children.into_iter().zip(child_steps(&facts)) {
				if child_step.as_ref() == Some(step) {
					next.push(child);
				}
			}
		}
		if next.is_empty() {
			return Err(AxError::ElementStale("selector element not found".into()));
		}
		if next.len() > MAX_RESOLVE_FRONTIER {
			return Err(AxError::ElementAmbiguous("selector matches too many elements".into()));
		}
		frontier = next;
	}

	if frontier.len() > 1
		&& let Some(expected) = expect.name_hash
	{
		frontier.retain(|n| n.live_name_hash() == expected);
	}
	match frontier.len() {
		0 => Err(AxError::ElementAmbiguous("selector matches multiple elements".into())),
		1 => {
			let node = frontier.remove(0);
			if let Some(expected) = expect.name_hash
				&& node.live_name_hash() != expected
			{
				return Err(AxError::TargetMismatch("element name changed since inspection".into()));
			}
			Ok((node, window))
		},
		_ => Err(AxError::ElementAmbiguous("selector matches multiple elements".into())),
	}
}

#[cfg(test)]
mod tests {
	use std::rc::Rc;

	use super::*;

	#[derive(Debug)]
	struct Fake {
		role:       &'static str,
		subrole:    &'static str,
		identifier: Option<&'static str>,
		title:      Option<&'static str>,
		children:   Vec<Rc<Fake>>,
	}

	#[derive(Debug, Clone)]
	struct F(Rc<Fake>);

	impl AxNode for F {
		fn facts(&self) -> ChildFacts {
			ChildFacts {
				role:       self.0.role.into(),
				subrole:    self.0.subrole.into(),
				identifier: self.0.identifier.map(Into::into),
			}
		}

		fn children(&self) -> Vec<Self> {
			self.0.children.iter().cloned().map(F).collect()
		}

		fn title(&self) -> Option<String> {
			self.0.title.map(Into::into)
		}

		fn live_name_hash(&self) -> String {
			name_hash(self.0.title, None, None)
		}
	}

	fn node(
		role: &'static str,
		identifier: Option<&'static str>,
		title: Option<&'static str>,
		children: Vec<Rc<Fake>>,
	) -> Rc<Fake> {
		Rc::new(Fake { role, subrole: "", identifier, title, children })
	}

	fn win(title: &'static str, children: Vec<Rc<Fake>>) -> F {
		F(Rc::new(Fake {
			role: "AXWindow",
			subrole: "AXStandardWindow",
			identifier: None,
			title: Some(title),
			children,
		}))
	}

	fn sel(path: Vec<AxStep>, key: AxStep) -> AxSelector {
		AxSelector {
			app: "com.example.fixture".into(),
			key,
			path,
			v: 1,
			window: AxWindowKey {
				identifier: None,
				role:       "AXWindow".into(),
				subrole:    "AXStandardWindow".into(),
			},
		}
	}

	fn ord(role: &str, n: u32) -> AxStep {
		AxStep { identifier: None, ordinal: Some(n), role: role.into() }
	}

	fn ident(role: &str, id: &str) -> AxStep {
		AxStep { identifier: Some(id.into()), ordinal: None, role: role.into() }
	}

	#[test]
	fn canonical_json_and_ref_are_stable_and_name_free() {
		let s = sel(vec![ord("AXGroup", 0)], ident("AXButton", "save"));
		assert_eq!(
			s.canonical_json(),
			r#"{"app":"com.example.fixture","key":{"identifier":"save","role":"AXButton"},"path":[{"ordinal":0,"role":"AXGroup"}],"v":1,"window":{"role":"AXWindow","subrole":"AXStandardWindow"}}"#
		);
		let r = s.reference();
		assert!(r.starts_with("r1_") && r.len() == 19, "{r}");
		assert_eq!(r, s.clone().reference());
		assert_eq!(AxSelector::parse(&s.canonical_json()).unwrap().reference(), r);
		assert_ne!(r, sel(vec![ord("AXGroup", 1)], ident("AXButton", "save")).reference());
	}

	#[test]
	fn parse_rejects_invalid_selectors() {
		let bad = [
			"not json",
			r#"{"app":"pid:3","key":{"ordinal":0,"role":"AXButton"},"path":[],"v":1,"window":{"role":"AXWindow","subrole":""}}"#,
			r#"{"app":"a","key":{"identifier":"x","ordinal":0,"role":"AXButton"},"path":[],"v":1,"window":{"role":"AXWindow","subrole":""}}"#,
			r#"{"app":"a","key":{"ordinal":0,"role":"AXButton"},"path":[],"v":2,"window":{"role":"AXWindow","subrole":""}}"#,
			r#"{"app":"a","key":{"ordinal":0,"role":"AXButton"},"path":[],"v":1,"window":{"role":"AXWindow","subrole":""},"x":1}"#,
		];
		for b in bad {
			assert!(AxSelector::parse(b).is_err(), "{b}");
		}
		assert!(is_selector_json(" {\"v\":1}"));
		assert!(!is_selector_json("r1_abc"));
	}

	#[test]
	fn child_steps_skip_secure_and_count_same_role_ordinals() {
		let f = |role: &str, subrole: &str, id: Option<&str>| ChildFacts {
			role:       role.into(),
			subrole:    subrole.into(),
			identifier: id.map(Into::into),
		};
		let steps = child_steps(&[
			f("AXButton", "", None),
			f("AXTextField", "AXSecureTextField", None),
			f("AXTextField", "", None),
			f("AXButton", "", Some("ok")),
			f("AXButton", "", None),
			f("", "", None),
		]);
		assert_eq!(steps, vec![
			Some(ord("AXButton", 0)),
			None,
			Some(ord("AXTextField", 0)),
			Some(ident("AXButton", "ok")),
			Some(ord("AXButton", 2)),
			None,
		]);
	}

	#[test]
	fn resolver_distinguishes_same_name_siblings_by_ordinal() {
		let w = win("Doc", vec![
			node("AXButton", None, Some("Add"), vec![]),
			node("AXButton", None, Some("Add"), vec![]),
		]);
		let (second, _) = resolve_selector(
			vec![w.clone()],
			&sel(vec![], ord("AXButton", 1)),
			ResolveExpect::default(),
		)
		.unwrap();
		assert!(Rc::ptr_eq(&second.0, &w.0.children[1]));
		assert!(matches!(
			resolve_selector(vec![w], &sel(vec![], ord("AXButton", 2)), ResolveExpect::default()),
			Err(AxError::ElementStale(_))
		));
	}

	#[test]
	fn resolver_ambiguity_narrowing_and_name_mismatch() {
		let w = win("Doc", vec![node("AXGroup", None, None, vec![
			node("AXButton", Some("go"), Some("Delete"), vec![]),
			node("AXButton", Some("go"), Some("Cancel"), vec![]),
		])]);
		let s = sel(vec![ord("AXGroup", 0)], ident("AXButton", "go"));
		assert!(matches!(
			resolve_selector(vec![w.clone()], &s, ResolveExpect::default()),
			Err(AxError::ElementAmbiguous(_))
		));
		let cancel = name_hash(Some("Cancel"), None, None);
		let (hit, _) = resolve_selector(vec![w.clone()], &s, ResolveExpect {
			window_title_hash: None,
			name_hash:         Some(&cancel),
		})
		.unwrap();
		assert_eq!(hit.0.title, Some("Cancel"));

		let same = win("Doc", vec![node("AXGroup", None, None, vec![
			node("AXButton", Some("go"), Some("Delete"), vec![]),
			node("AXButton", Some("go"), Some("Delete"), vec![]),
		])]);
		let delete = name_hash(Some("Delete"), None, None);
		assert!(matches!(
			resolve_selector(vec![same], &s, ResolveExpect {
				window_title_hash: None,
				name_hash:         Some(&delete),
			}),
			Err(AxError::ElementAmbiguous(_))
		));

		let renamed = win("Doc", vec![node("AXButton", None, Some("Remove"), vec![])]);
		assert!(matches!(
			resolve_selector(vec![renamed], &sel(vec![], ord("AXButton", 0)), ResolveExpect {
				window_title_hash: None,
				name_hash:         Some(&delete),
			}),
			Err(AxError::TargetMismatch(_))
		));
	}

	#[test]
	fn resolver_disambiguates_windows_by_title_hash() {
		let a = win("Alpha", vec![node("AXButton", None, Some("A"), vec![])]);
		let b = win("Beta", vec![node("AXButton", None, Some("B"), vec![])]);
		let s = sel(vec![], ord("AXButton", 0));
		assert!(matches!(
			resolve_selector(vec![a.clone(), b.clone()], &s, ResolveExpect::default()),
			Err(AxError::ElementAmbiguous(_))
		));
		let beta = window_title_hash(Some("Beta"));
		let (hit, window) = resolve_selector(vec![a, b], &s, ResolveExpect {
			window_title_hash: Some(&beta),
			name_hash:         None,
		})
		.unwrap();
		assert_eq!(hit.0.title, Some("B"));
		assert_eq!(window.0.title, Some("Beta"));
	}

	#[test]
	fn tokens_change_with_identity_name_and_dialog_only() {
		let n = name_hash(Some("Delete"), None, None);
		let base = element_token("r1_x", "AXButton", None, &n, false, None);
		assert_eq!(base, element_token("r1_x", "AXButton", None, &n, false, None));
		assert_ne!(base, element_token("r1_y", "AXButton", None, &n, false, None));
		assert_ne!(
			base,
			element_token("r1_x", "AXButton", None, &name_hash(Some("Keep"), None, None), false, None)
		);
		assert_ne!(base, element_token("r1_x", "AXButton", None, &n, false, Some("Delete all?")));
		assert_eq!(
			name_hash(Some("  Save\n File "), None, None),
			name_hash(Some("save file"), None, None)
		);
	}

	#[test]
	fn app_ids_and_exclusion_fail_closed() {
		assert_eq!(app_id_for(Some("com.a"), Some("/x"), 1), "com.a");
		assert_eq!(app_id_for(None, Some("/usr/bin/x"), 1), "exe:/usr/bin/x");
		assert_eq!(app_id_for(None, None, 7), "pid:7");
		assert!(!app_id_issues_refs("pid:7"));

		let ex = vec!["com.agilebits.onepassword7".to_string(), "exe:/opt/secret".to_string()];
		assert_eq!(check_app_exclusion(Some("com.apple.TextEdit"), None, &ex), Ok(()));
		assert_eq!(
			check_app_exclusion(Some("com.AgileBits.onepassword7"), None, &ex),
			Err(AxError::AppExcluded)
		);
		assert_eq!(
			check_app_exclusion(Some("com.agilebits.onepassword7.helper"), None, &ex),
			Err(AxError::AppExcluded)
		);
		assert_eq!(check_app_exclusion(Some("com.agilebits.onepassword70"), None, &ex), Ok(()));
		assert_eq!(check_app_exclusion(None, Some("/opt/secret"), &ex), Err(AxError::AppExcluded));
		assert_eq!(check_app_exclusion(None, Some("/usr/bin/vim"), &ex), Ok(()));
		assert_eq!(
			check_app_exclusion(None, Some("/Applications/X.app/Contents/MacOS/X"), &ex),
			Err(AxError::AppExcluded)
		);
		assert_eq!(check_app_exclusion(None, None, &ex), Err(AxError::AppExcluded));
		assert_eq!(check_app_exclusion(None, None, &[]), Ok(()));
	}
}
