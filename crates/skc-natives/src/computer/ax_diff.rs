//! Ref-keyed diff between two AX snapshots of the same app (K4 `diff_from`).
//!
//! Reports `added` / `removed` refs and `changed` refs with field names only
//! (`name`, `value`, `enabled`, `frame`); values themselves are never echoed.

use std::collections::HashMap;

use super::{AxElementRecord, ax_ref::name_hash};

/// Maximum entries (added + removed + changed) reported per diff.
pub const MAX_DIFF_ENTRIES: usize = 60;

/// One changed element and the names of the fields that changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AxDiffChange {
	pub reference: String,
	pub fields:    Vec<&'static str>,
}

/// Diff between snapshot `from_snapshot_id` and `to_snapshot_id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AxDiff {
	pub from_snapshot_id: u32,
	pub to_snapshot_id:   u32,
	pub added:            Vec<String>,
	pub removed:          Vec<String>,
	pub changed:          Vec<AxDiffChange>,
	pub truncated:        bool,
}

const fn frame_key(el: &AxElementRecord) -> (i64, i64, i64, i64) {
	(el.x.round() as i64, el.y.round() as i64, el.width.round() as i64, el.height.round() as i64)
}

/// First element per ref, in snapshot order. Elements without refs are
/// ignored (they have no stable identity to diff against).
fn by_ref(elements: &[AxElementRecord]) -> (Vec<&str>, HashMap<&str, &AxElementRecord>) {
	let mut order = Vec::new();
	let mut map = HashMap::new();
	for el in elements {
		if let Some(r) = el.reference.as_deref()
			&& !map.contains_key(r)
		{
			order.push(r);
			map.insert(r, el);
		}
	}
	(order, map)
}

/// Compute the bounded ref-keyed diff.
#[must_use]
pub fn diff_elements(
	from_snapshot_id: u32,
	to_snapshot_id: u32,
	old: &[AxElementRecord],
	new: &[AxElementRecord],
) -> AxDiff {
	let (old_order, old_map) = by_ref(old);
	let (new_order, new_map) = by_ref(new);
	let mut diff = AxDiff {
		from_snapshot_id,
		to_snapshot_id,
		added: Vec::new(),
		removed: Vec::new(),
		changed: Vec::new(),
		truncated: false,
	};
	let mut budget = MAX_DIFF_ENTRIES;
	let mut take = |diff: &mut AxDiff| {
		if budget == 0 {
			diff.truncated = true;
			false
		} else {
			budget -= 1;
			true
		}
	};

	for r in &new_order {
		let Some(prev) = old_map.get(r) else {
			if take(&mut diff) {
				diff.added.push((*r).to_string());
			}
			continue;
		};
		let cur = new_map[r];
		let mut fields = Vec::new();
		if name_hash(prev.title.as_deref(), prev.label.as_deref(), prev.placeholder.as_deref())
			!= name_hash(cur.title.as_deref(), cur.label.as_deref(), cur.placeholder.as_deref())
		{
			fields.push("name");
		}
		if prev.value_preview != cur.value_preview {
			fields.push("value");
		}
		if prev.enabled != cur.enabled {
			fields.push("enabled");
		}
		if frame_key(prev) != frame_key(cur) {
			fields.push("frame");
		}
		if !fields.is_empty() && take(&mut diff) {
			diff
				.changed
				.push(AxDiffChange { reference: (*r).to_string(), fields });
		}
	}
	for r in old_order {
		if !new_map.contains_key(r) && take(&mut diff) {
			diff.removed.push(r.to_string());
		}
	}
	diff
}

#[cfg(test)]
mod tests {
	use super::*;

	fn el(reference: Option<&str>, title: &str, value: Option<&str>, x: f64) -> AxElementRecord {
		AxElementRecord {
			id: 1,
			role: "AXButton".into(),
			subrole: None,
			title: Some(title.into()),
			label: None,
			placeholder: None,
			identifier: None,
			value_preview: value.map(Into::into),
			enabled: true,
			actionable: true,
			in_dialog: false,
			dialog_text: None,
			x,
			y: 0.0,
			width: 10.0,
			height: 10.0,
			reference: reference.map(Into::into),
			selector: None,
			token: String::new(),
			window_id: None,
			surface_only: false,
		}
	}

	#[test]
	fn reports_added_removed_and_changed_field_names_only() {
		let old = vec![
			el(Some("r1_a"), "Save", Some("secret-ish"), 0.0),
			el(Some("r1_b"), "Gone", None, 0.0),
			el(None, "NoRef", None, 0.0),
		];
		let mut moved = el(Some("r1_a"), "Save As", Some("other"), 5.0);
		moved.enabled = false;
		let new = vec![moved, el(Some("r1_c"), "New", None, 0.0)];
		let d = diff_elements(1, 2, &old, &new);
		assert_eq!(d.added, vec!["r1_c"]);
		assert_eq!(d.removed, vec!["r1_b"]);
		assert_eq!(d.changed, vec![AxDiffChange {
			reference: "r1_a".into(),
			fields:    vec!["name", "value", "enabled", "frame"],
		}]);
		assert!(!d.truncated);
		assert!(!format!("{d:?}").contains("secret-ish"));
	}

	#[test]
	fn bounds_entries_and_flags_truncation() {
		let refs: Vec<String> = (0..70).map(|i| format!("r1_{i}")).collect();
		let new: Vec<_> = refs.iter().map(|r| el(Some(r), "x", None, 0.0)).collect();
		let d = diff_elements(1, 2, &[], &new);
		assert_eq!(d.added.len(), MAX_DIFF_ENTRIES);
		assert!(d.truncated);
		assert_eq!(diff_elements(1, 2, &new, &new).changed.len(), 0);
	}
}
