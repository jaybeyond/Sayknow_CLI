//! macOS physical display discovery and geometry model (⑪ M1).
//!
//! Uses only CoreGraphics (no TCC permissions required). Deduplicates mirrored
//! display sets into a single logical entry, excludes any active SKC virtual
//! display (⑧), assigns deterministic 1-based indices sorted by `(origin_x,
//! origin_y)`, and computes relative positions against the main display.

use std::{
	collections::{HashSet, hash_map::DefaultHasher},
	ffi::c_void,
	hash::{Hash, Hasher},
};

use crate::computer::{coords::NormalizedDisplay, virtual_display};

const MAX_DISPLAYS: u32 = 32;
const JS_SAFE_INTEGER_BITS: u32 = 53;
const DISPLAY_EPOCH_MASK: u64 = (1_u64 << JS_SAFE_INTEGER_BITS) - 1;

#[repr(C)]
#[derive(Clone, Copy)]
struct CgPoint {
	x: f64,
	y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CgSize {
	width:  f64,
	height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CgRect {
	origin: CgPoint,
	size:   CgSize,
}

type CgDirectDisplayId = u32;
type CgDisplayModeRef = *mut c_void;
type CfUuidRef = *const c_void;
type CfStringRef = *const c_void;
type CfTypeRef = *const c_void;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	fn CGGetOnlineDisplayList(
		max_displays: u32,
		online_displays: *mut CgDirectDisplayId,
		display_count: *mut u32,
	) -> i32;
	fn CGMainDisplayID() -> CgDirectDisplayId;
	fn CGDisplayBounds(display: CgDirectDisplayId) -> CgRect;
	fn CGDisplayPixelsWide(display: CgDirectDisplayId) -> usize;
	fn CGDisplayPixelsHigh(display: CgDirectDisplayId) -> usize;
	fn CGDisplayCopyDisplayMode(display: CgDirectDisplayId) -> CgDisplayModeRef;
	fn CGDisplayModeGetPixelWidth(mode: CgDisplayModeRef) -> usize;
	fn CGDisplayModeGetPixelHeight(mode: CgDisplayModeRef) -> usize;
	fn CGDisplayModeRelease(mode: CgDisplayModeRef);
	fn CGDisplayIsBuiltin(display: CgDirectDisplayId) -> u32;
	fn CGDisplayMirrorsDisplay(display: CgDirectDisplayId) -> CgDirectDisplayId;
	fn CGDisplayCreateUUIDFromDisplayID(display: CgDirectDisplayId) -> CfUuidRef;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
	fn CFUUIDCreateString(alloc: *const c_void, uuid: CfUuidRef) -> CfStringRef;
	fn CFStringGetCString(
		the_string: CfStringRef,
		buffer: *mut std::ffi::c_char,
		buffer_size: isize,
		encoding: u32,
	) -> bool;
	fn CFRelease(cf: CfTypeRef);
}

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

/// One physical display visible to SKC display scoping (⑪ M1).
#[derive(Debug, Clone, PartialEq)]
pub struct DisplayInfo {
	pub index:      u32,
	pub uuid:       String,
	pub display_id: u32,
	pub origin_x:   f64,
	pub origin_y:   f64,
	pub width_pt:   f64,
	pub height_pt:  f64,
	pub width_px:   u32,
	pub height_px:  u32,
	pub scale_x:    f64,
	pub scale_y:    f64,
	pub main:       bool,
	pub builtin:    bool,
	pub mirrored:   bool,
	pub position:   String,
	pub name:       Option<String>,
}

impl DisplayInfo {
	#[must_use]
	pub const fn to_normalized(&self) -> NormalizedDisplay {
		NormalizedDisplay::new(
			self.width_px,
			self.height_px,
			self.scale_x,
			self.scale_y,
			self.origin_x,
			self.origin_y,
		)
	}

	#[must_use]
	pub fn epoch(&self) -> u64 {
		display_epoch_with_uuid(&self.to_normalized(), &self.uuid)
	}
}

/// Stable 53-bit geometry + UUID hash for stale-display checks.
#[must_use]
pub fn display_epoch_with_uuid(display: &NormalizedDisplay, uuid: &str) -> u64 {
	let mut hasher = DefaultHasher::new();
	uuid.hash(&mut hasher);
	display.width_px.hash(&mut hasher);
	display.height_px.hash(&mut hasher);
	display.scale_x.to_bits().hash(&mut hasher);
	display.scale_y.to_bits().hash(&mut hasher);
	display.origin_x.to_bits().hash(&mut hasher);
	display.origin_y.to_bits().hash(&mut hasher);
	hasher.finish() & DISPLAY_EPOCH_MASK
}

/// Raw display snapshot before deduplication/indexing (unit-testable).
#[derive(Debug, Clone)]
pub struct RawDisplay {
	pub display_id: u32,
	pub uuid:       String,
	pub origin_x:   f64,
	pub origin_y:   f64,
	pub width_pt:   f64,
	pub height_pt:  f64,
	pub width_px:   u32,
	pub height_px:  u32,
	pub main:       bool,
	pub builtin:    bool,
	pub mirrors_id: u32,
	pub name:       Option<String>,
}

/// Pure transformation from raw OS display entries to deduplicated, indexed
/// [`DisplayInfo`] entries (excluding `exclude_virtual_id`).
#[must_use]
pub fn normalize_displays(raw: &[RawDisplay], exclude_virtual_id: Option<u32>) -> Vec<DisplayInfo> {
	let mut mirrored_targets: HashSet<u32> = HashSet::new();
	for d in raw {
		if d.mirrors_id != 0 {
			mirrored_targets.insert(d.mirrors_id);
		}
	}

	let filtered: Vec<&RawDisplay> = raw
		.iter()
		.filter(|d| exclude_virtual_id != Some(d.display_id))
		.filter(|d| d.mirrors_id == 0)
		.collect();

	let main_ref = filtered.iter().copied().find(|d| d.main);

	let mut list: Vec<DisplayInfo> = filtered
		.into_iter()
		.map(|d| {
			let scale_x = if d.width_pt > 0.0 {
				f64::from(d.width_px) / d.width_pt
			} else {
				1.0
			};
			let scale_y = if d.height_pt > 0.0 {
				f64::from(d.height_px) / d.height_pt
			} else {
				1.0
			};
			let position = classify_position(d, main_ref);
			DisplayInfo {
				index: 0,
				uuid: d.uuid.clone(),
				display_id: d.display_id,
				origin_x: d.origin_x,
				origin_y: d.origin_y,
				width_pt: d.width_pt,
				height_pt: d.height_pt,
				width_px: d.width_px,
				height_px: d.height_px,
				scale_x,
				scale_y,
				main: d.main,
				builtin: d.builtin,
				mirrored: mirrored_targets.contains(&d.display_id),
				position,
				name: d.name.clone(),
			}
		})
		.collect();

	list.sort_by(|a, b| {
		a.origin_x
			.total_cmp(&b.origin_x)
			.then_with(|| a.origin_y.total_cmp(&b.origin_y))
			.then_with(|| a.display_id.cmp(&b.display_id))
	});

	for (i, d) in list.iter_mut().enumerate() {
		d.index = (i + 1) as u32;
	}
	list
}

fn classify_position(d: &RawDisplay, main: Option<&RawDisplay>) -> String {
	if d.main {
		return "main".to_string();
	}
	let Some(m) = main else {
		return "main".to_string();
	};
	let cx = d.origin_x + d.width_pt / 2.0;
	let cy = d.origin_y + d.height_pt / 2.0;
	let mcx = m.origin_x + m.width_pt / 2.0;
	let mcy = m.origin_y + m.height_pt / 2.0;
	let dx = cx - mcx;
	let dy = cy - mcy;
	if dx.abs() >= dy.abs() {
		if dx < 0.0 {
			"left".to_string()
		} else {
			"right".to_string()
		}
	} else if dy < 0.0 {
		"above".to_string()
	} else {
		"below".to_string()
	}
}

/// Enumerate all online physical displays on macOS (excluding SKC virtual
/// display).
#[must_use]
pub fn list_displays() -> Vec<DisplayInfo> {
	let mut ids = [0u32; MAX_DISPLAYS as usize];
	let mut count: u32 = 0;
	// SAFETY: valid buffer of length MAX_DISPLAYS.
	let rc = unsafe { CGGetOnlineDisplayList(MAX_DISPLAYS, ids.as_mut_ptr(), &raw mut count) };
	if rc != 0 || count == 0 {
		return vec![];
	}
	// SAFETY: pure CoreGraphics display query.
	let main_id = unsafe { CGMainDisplayID() };
	let mut raw = Vec::with_capacity(count as usize);
	for &display_id in &ids[..(count as usize).min(ids.len())] {
		// SAFETY: `display_id` was returned by `CGGetOnlineDisplayList`.
		let bounds = unsafe { CGDisplayBounds(display_id) };
		// SAFETY: `CGDisplayCopyDisplayMode` returns a retained mode or null; released
		// before return.
		let (w_px, h_px) = unsafe {
			let mode = CGDisplayCopyDisplayMode(display_id);
			if mode.is_null() {
				(CGDisplayPixelsWide(display_id), CGDisplayPixelsHigh(display_id))
			} else {
				let dims = (CGDisplayModeGetPixelWidth(mode), CGDisplayModeGetPixelHeight(mode));
				CGDisplayModeRelease(mode);
				dims
			}
		};
		let uuid = display_uuid(display_id);
		// SAFETY: pure CoreGraphics display attribute queries for an online display id.
		let builtin = unsafe { CGDisplayIsBuiltin(display_id) != 0 };
		// SAFETY: pure CoreGraphics display attribute query for an online display id.
		let mirrors_id = unsafe { CGDisplayMirrorsDisplay(display_id) };
		raw.push(RawDisplay {
			display_id,
			uuid,
			origin_x: bounds.origin.x,
			origin_y: bounds.origin.y,
			width_pt: bounds.size.width,
			height_pt: bounds.size.height,
			width_px: w_px as u32,
			height_px: h_px as u32,
			main: display_id == main_id,
			builtin,
			mirrors_id,
			name: None,
		});
	}
	normalize_displays(&raw, virtual_display::active_display_id())
}

fn display_uuid(display_id: CgDirectDisplayId) -> String {
	// SAFETY: CoreGraphics/CoreFoundation UUID lookup, released on every path.
	unsafe {
		let uuid = CGDisplayCreateUUIDFromDisplayID(display_id);
		if uuid.is_null() {
			return format!("display-{display_id}");
		}
		let cf_str = CFUUIDCreateString(std::ptr::null(), uuid);
		CFRelease(uuid);
		if cf_str.is_null() {
			return format!("display-{display_id}");
		}
		let mut buf = [0u8; 128];
		let ok = CFStringGetCString(
			cf_str,
			buf.as_mut_ptr().cast::<std::ffi::c_char>(),
			buf.len() as isize,
			K_CF_STRING_ENCODING_UTF8,
		);
		CFRelease(cf_str);
		if !ok {
			return format!("display-{display_id}");
		}
		let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
		String::from_utf8_lossy(&buf[..nul]).into_owned()
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn normalizes_sorts_deduplicates_mirrors_and_excludes_virtual() {
		let raw = vec![
			RawDisplay {
				display_id: 2,
				uuid:       "uuid-right".into(),
				origin_x:   1728.0,
				origin_y:   0.0,
				width_pt:   2560.0,
				height_pt:  1440.0,
				width_px:   2560,
				height_px:  1440,
				main:       false,
				builtin:    false,
				mirrors_id: 0,
				name:       None,
			},
			RawDisplay {
				display_id: 1,
				uuid:       "uuid-main".into(),
				origin_x:   0.0,
				origin_y:   0.0,
				width_pt:   1728.0,
				height_pt:  1117.0,
				width_px:   3456,
				height_px:  2234,
				main:       true,
				builtin:    true,
				mirrors_id: 0,
				name:       None,
			},
			RawDisplay {
				display_id: 3,
				uuid:       "uuid-left".into(),
				origin_x:   -1920.0,
				origin_y:   0.0,
				width_pt:   1920.0,
				height_pt:  1080.0,
				width_px:   1920,
				height_px:  1080,
				main:       false,
				builtin:    false,
				mirrors_id: 0,
				name:       None,
			},
			// Mirror slave of main (id=1).
			RawDisplay {
				display_id: 4,
				uuid:       "uuid-mirror".into(),
				origin_x:   0.0,
				origin_y:   0.0,
				width_pt:   1728.0,
				height_pt:  1117.0,
				width_px:   3456,
				height_px:  2234,
				main:       false,
				builtin:    false,
				mirrors_id: 1,
				name:       None,
			},
			// SKC virtual display (id=99) must be excluded.
			RawDisplay {
				display_id: 99,
				uuid:       "uuid-virtual".into(),
				origin_x:   4288.0,
				origin_y:   0.0,
				width_pt:   1280.0,
				height_pt:  720.0,
				width_px:   1280,
				height_px:  720,
				main:       false,
				builtin:    false,
				mirrors_id: 0,
				name:       None,
			},
		];

		let out = normalize_displays(&raw, Some(99));
		assert_eq!(out.len(), 3);
		assert_eq!(out[0].index, 1);
		assert_eq!(out[0].uuid, "uuid-left");
		assert_eq!(out[0].position, "left");
		assert_eq!(out[1].index, 2);
		assert_eq!(out[1].uuid, "uuid-main");
		assert_eq!(out[1].position, "main");
		assert!(out[1].mirrored);
		assert_eq!(out[2].index, 3);
		assert_eq!(out[2].uuid, "uuid-right");
		assert_eq!(out[2].position, "right");
		assert!(!out[2].mirrored);
	}
}
