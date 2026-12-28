//! `ScreenCaptureKit` primary-display capture with an app filter (macOS 14+).
//!
//! # Overview
//! Thin Rust side of `screen.m` (ARC Objective-C, compiled by `build.rs`,
//! `ScreenCaptureKit` weak-linked). One call captures one full-display frame
//! through an `SCContentFilter`, so filtered-out applications never reach the
//! pixel buffer. The frame carries the same [`NormalizedDisplay`] descriptor
//! and display epoch as the legacy CoreGraphics path in [`super::capture`], so
//! callers can check SCK/legacy geometry equivalence (stage 0 (a)).
//!
//! The call blocks the current thread until `deadline`; run it off the JS
//! thread. A timed-out call returns [`ScreenError::Timeout`] and the late SCK
//! callback is discarded natively.
//!
//! Errors carry only status and OS error codes, never pixels or window text.

use std::{
	fmt,
	time::{Duration, Instant},
};

use crate::computer::{
	capture::{display_epoch, encode_png, next_capture_id},
	coords::NormalizedDisplay,
};

/// Mirrors `SkcSckFrame` in `screen.m`.
#[repr(C)]
struct SkcSckFrame {
	rgba:              *mut u8,
	rgba_len:          usize,
	width_px:          u32,
	height_px:         u32,
	frame_x:           f64,
	frame_y:           f64,
	frame_width:       f64,
	frame_height:      f64,
	point_pixel_scale: f64,
	display_id:        u32,
	matched_app_count: u32,
	os_error_code:     i64,
}

impl SkcSckFrame {
	const fn empty() -> Self {
		Self {
			rgba:              std::ptr::null_mut(),
			rgba_len:          0,
			width_px:          0,
			height_px:         0,
			frame_x:           0.0,
			frame_y:           0.0,
			frame_width:       0.0,
			frame_height:      0.0,
			point_pixel_scale: 0.0,
			display_id:        0,
			matched_app_count: 0,
			os_error_code:     0,
		}
	}
}

// Status codes; keep in sync with `screen.m`.
const SKC_SCK_OK: i32 = 0;
const SKC_SCK_UNAVAILABLE: i32 = 1;
const SKC_SCK_CONTENT_FAILED: i32 = 2;
const SKC_SCK_DISPLAY_NOT_FOUND: i32 = 3;
const SKC_SCK_CAPTURE_FAILED: i32 = 4;
const SKC_SCK_TIMEOUT: i32 = 5;
const SKC_SCK_CONTEXT_FAILED: i32 = 6;
const SKC_SCK_INVALID_ARGUMENT: i32 = 7;

const SKC_SCK_FILTER_ONLY_APPS: i32 = 0;
const SKC_SCK_FILTER_EXCEPT_APPS: i32 = 1;

unsafe extern "C" {
	fn skc_sck_available() -> i32;
	fn skc_sck_capture_display(
		display_id: u32,
		mode: i32,
		pids: *const i32,
		pid_count: usize,
		timeout_ms: u64,
		out: *mut SkcSckFrame,
	) -> i32;
	fn skc_sck_free_frame(frame: *mut SkcSckFrame);
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	fn CGMainDisplayID() -> u32;
}

/// Which applications' windows the captured frame may contain.
#[derive(Debug, Clone, Copy)]
pub enum AppFilter<'a> {
	/// Only windows of these process ids; everything else, including other
	/// apps, the menu bar and the wallpaper, is left out. An empty slice
	/// excludes every application.
	OnlyApps(&'a [i32]),
	/// Everything on the display except windows of these process ids.
	ExceptApps(&'a [i32]),
}

/// Reason a `ScreenCaptureKit` capture failed. Content-free by design.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScreenError {
	/// macOS older than 14 or `ScreenCaptureKit` classes missing at runtime.
	Unavailable,
	/// `SCShareableContent` failed (commonly Screen Recording not granted).
	ContentFailed { os_code: i64 },
	/// The primary display is not in the shareable content.
	DisplayNotFound,
	/// `SCScreenshotManager` returned no image.
	CaptureFailed { os_code: i64 },
	/// The deadline passed before `ScreenCaptureKit` answered.
	Timeout,
	/// A Core Graphics context or pixel buffer could not be created.
	ContextFailed,
	/// Rejected arguments (unexpected native contract violation).
	InvalidArgument,
	/// The frame could not be PNG-encoded.
	Encode(String),
	/// Unknown native status code.
	Unknown(i32),
}

impl fmt::Display for ScreenError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Unavailable => write!(f, "ScreenCaptureKit capture requires macOS 14 or newer"),
			Self::ContentFailed { os_code } => {
				write!(f, "ScreenCaptureKit shareable content unavailable (os code {os_code})")
			},
			Self::DisplayNotFound => write!(f, "primary display is not shareable"),
			Self::CaptureFailed { os_code } => {
				write!(f, "ScreenCaptureKit returned no image (os code {os_code})")
			},
			Self::Timeout => write!(f, "ScreenCaptureKit capture timed out"),
			Self::ContextFailed => write!(f, "failed to create a capture pixel buffer"),
			Self::InvalidArgument => write!(f, "invalid ScreenCaptureKit capture arguments"),
			Self::Encode(reason) => write!(f, "failed to encode captured frame as PNG: {reason}"),
			Self::Unknown(status) => write!(f, "ScreenCaptureKit capture failed (status {status})"),
		}
	}
}

impl std::error::Error for ScreenError {}

/// A filtered full-display frame.
pub struct ScreenFrame {
	/// Coordinate descriptor; same derivation as the legacy capture path.
	pub display:           NormalizedDisplay,
	/// Display geometry hash, comparable with
	/// [`super::capture::current_display_epoch`].
	pub display_epoch:     u64,
	/// Process-local opaque capture id (shared counter with legacy capture).
	pub capture_id:        u32,
	/// `CGDirectDisplayID` of the captured display.
	pub display_id:        u32,
	/// `SCContentFilter.pointPixelScale` reported by `ScreenCaptureKit`.
	pub point_pixel_scale: f64,
	/// Number of running applications the filter's pid list matched.
	pub matched_apps:      u32,
	/// PNG-encoded RGBA (sRGB) bytes.
	pub png:               Vec<u8>,
}

/// Which backend handles a capture request per the K5 OS contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureBackend {
	/// macOS 14+: `ScreenCaptureKit` with app exclusion filter.
	ScreenCaptureKit,
	/// macOS <14: legacy `CGDisplayCreateImage` for unfiltered display capture
	/// only.
	LegacyCoreGraphics,
}

/// Pure OS-branch selector (unit-testable with an injected major version).
///
/// - macOS 14+: always `ScreenCaptureKit` (never falls back to unfiltered
///   legacy).
/// - macOS <14: `LegacyCoreGraphics` only when capturing the full display with
///   no exclusions; otherwise `Err("COMPUTER_CAPTURE_UNSUPPORTED_OS")`.
pub const fn select_capture_backend(
	macos_major: u32,
	is_display_target: bool,
	has_exclusions: bool,
) -> Result<CaptureBackend, &'static str> {
	if macos_major >= 14 {
		Ok(CaptureBackend::ScreenCaptureKit)
	} else if is_display_target && !has_exclusions {
		Ok(CaptureBackend::LegacyCoreGraphics)
	} else {
		Err("COMPUTER_CAPTURE_UNSUPPORTED_OS")
	}
}

/// Parse the major version from `kern.osproductversion` (e.g. `"15.3.1"` ->
/// `15`).
#[must_use]
pub fn parse_macos_major(version: &str) -> u32 {
	version
		.trim()
		.split('.')
		.next()
		.and_then(|major| major.parse::<u32>().ok())
		.unwrap_or(0)
}

/// Current macOS major version via `sysctlbyname("kern.osproductversion")`.
#[must_use]
pub fn macos_major_version() -> u32 {
	let mut buf = [0u8; 64];
	let mut len = buf.len();
	let name = c"kern.osproductversion";
	// SAFETY: valid C string and writable buffer of length `len`.
	let rc = unsafe {
		libc::sysctlbyname(
			name.as_ptr(),
			buf.as_mut_ptr().cast::<libc::c_void>(),
			&raw mut len,
			std::ptr::null_mut(),
			0,
		)
	};
	if rc != 0 || len == 0 {
		return 0;
	}
	let nul = buf[..len].iter().position(|&b| b == 0).unwrap_or(len);
	std::str::from_utf8(&buf[..nul]).map_or(0, parse_macos_major)
}

/// Logical rectangle (CoreGraphics global points) cropped out of a display
/// frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LogicalCrop {
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
}

/// Crop an RGBA8888 buffer to `crop` in global logical points, returning the
/// cropped RGBA bytes and a [`NormalizedDisplay`] whose origin is the cropped
/// logical top-left.
pub fn crop_rgba(
	rgba: &[u8],
	full_w: u32,
	full_h: u32,
	display: &NormalizedDisplay,
	crop: LogicalCrop,
) -> Result<(Vec<u8>, NormalizedDisplay), ScreenError> {
	if !crop.x.is_finite()
		|| !crop.y.is_finite()
		|| !crop.width.is_finite()
		|| !crop.height.is_finite()
		|| crop.width <= 0.0
		|| crop.height <= 0.0
		|| !display.has_valid_scale()
	{
		return Err(ScreenError::InvalidArgument);
	}
	let disp_x0 = display.origin_x;
	let disp_y0 = display.origin_y;
	let disp_x1 = disp_x0 + f64::from(full_w) / display.scale_x;
	let disp_y1 = disp_y0 + f64::from(full_h) / display.scale_y;

	let x0_pt = crop.x.max(disp_x0);
	let y0_pt = crop.y.max(disp_y0);
	let x1_pt = (crop.x + crop.width).min(disp_x1);
	let y1_pt = (crop.y + crop.height).min(disp_y1);
	if x1_pt <= x0_pt || y1_pt <= y0_pt {
		return Err(ScreenError::InvalidArgument);
	}

	let px0 = (((x0_pt - disp_x0) * display.scale_x).floor().max(0.0) as u32).min(full_w);
	let py0 = (((y0_pt - disp_y0) * display.scale_y).floor().max(0.0) as u32).min(full_h);
	let px1 = (((x1_pt - disp_x0) * display.scale_x).ceil().max(0.0) as u32).min(full_w);
	let py1 = (((y1_pt - disp_y0) * display.scale_y).ceil().max(0.0) as u32).min(full_h);
	let out_w = px1.saturating_sub(px0);
	let out_h = py1.saturating_sub(py0);
	if out_w == 0 || out_h == 0 {
		return Err(ScreenError::InvalidArgument);
	}

	let expected = full_w as usize * full_h as usize * 4;
	if rgba.len() != expected {
		return Err(ScreenError::ContextFailed);
	}

	let src_stride = full_w as usize * 4;
	let dst_stride = out_w as usize * 4;
	let mut out = vec![0u8; dst_stride * out_h as usize];
	for row in 0..out_h as usize {
		let src_start = (py0 as usize + row) * src_stride + px0 as usize * 4;
		let dst_start = row * dst_stride;
		out[dst_start..dst_start + dst_stride]
			.copy_from_slice(&rgba[src_start..src_start + dst_stride]);
	}

	let cropped_display = NormalizedDisplay::new(
		out_w,
		out_h,
		display.scale_x,
		display.scale_y,
		disp_x0 + f64::from(px0) / display.scale_x,
		disp_y0 + f64::from(py0) / display.scale_y,
	);
	Ok((out, cropped_display))
}

/// Whether this process can use the `ScreenCaptureKit` capture path.
#[must_use]
pub fn screen_capture_kit_available() -> bool {
	// SAFETY: pure runtime OS-version and class lookup; no SCK call is made.
	unsafe { skc_sck_available() == 1 }
}

/// Capture `display_id` through `ScreenCaptureKit` with `filter` and optional
/// logical `crop` applied.
///
/// Blocks until the frame arrives or `deadline` passes.
///
/// # Errors
/// Returns [`ScreenError`] when `ScreenCaptureKit` is unavailable, permission
/// or content enumeration fails, the deadline passes, cropping is out of
/// bounds, or encoding fails. Never falls back to unfiltered legacy capture.
pub fn capture_display_filtered(
	display_id: u32,
	filter: AppFilter<'_>,
	crop: Option<LogicalCrop>,
	deadline: Instant,
) -> Result<ScreenFrame, ScreenError> {
	let remaining = deadline.saturating_duration_since(Instant::now());
	if remaining == Duration::ZERO {
		return Err(ScreenError::Timeout);
	}
	let timeout_ms = u64::try_from(remaining.as_millis())
		.unwrap_or(u64::MAX)
		.max(1);
	let (mode, pids) = match filter {
		AppFilter::OnlyApps(pids) => (SKC_SCK_FILTER_ONLY_APPS, pids),
		AppFilter::ExceptApps(pids) => (SKC_SCK_FILTER_EXCEPT_APPS, pids),
	};

	let mut raw = SkcSckFrame::empty();
	// SAFETY: `pids` outlives the call and `raw` is a valid out-pointer. On
	// success `raw.rgba` owns `rgba_len` bytes allocated by `screen.m`, freed
	// exactly once by `skc_sck_free_frame` below.
	let status = unsafe {
		skc_sck_capture_display(display_id, mode, pids.as_ptr(), pids.len(), timeout_ms, &raw mut raw)
	};
	if status != SKC_SCK_OK {
		return Err(status_error(status, raw.os_error_code));
	}

	let full_display = NormalizedDisplay::new(
		raw.width_px,
		raw.height_px,
		derive_scale(f64::from(raw.width_px), raw.frame_width),
		derive_scale(f64::from(raw.height_px), raw.frame_height),
		raw.frame_x,
		raw.frame_y,
	);
	let full_epoch = display_epoch(&full_display);

	let expected_len = raw.width_px as usize * raw.height_px as usize * 4;
	let encoded = if raw.rgba.is_null() || raw.rgba_len != expected_len {
		Err(ScreenError::ContextFailed)
	} else {
		// SAFETY: non-null buffer of exactly `rgba_len` bytes, alive until freed below.
		let rgba = unsafe { std::slice::from_raw_parts(raw.rgba, raw.rgba_len) };
		match crop {
			None => encode_png(rgba, raw.width_px, raw.height_px)
				.map(|png| (png, full_display))
				.map_err(|err| ScreenError::Encode(err.to_string())),
			Some(rect) => crop_rgba(rgba, raw.width_px, raw.height_px, &full_display, rect).and_then(
				|(cropped, cropped_display)| {
					encode_png(&cropped, cropped_display.width_px, cropped_display.height_px)
						.map(|png| (png, cropped_display))
						.map_err(|err| ScreenError::Encode(err.to_string()))
				},
			),
		}
	};
	// SAFETY: frees the native buffer once; `rgba` slice is no longer used.
	unsafe { skc_sck_free_frame(&raw mut raw) };
	let (png, display) = encoded?;

	Ok(ScreenFrame {
		display,
		display_epoch: full_epoch,
		capture_id: next_capture_id(),
		display_id: raw.display_id,
		point_pixel_scale: raw.point_pixel_scale,
		matched_apps: raw.matched_app_count,
		png,
	})
}

/// Capture the primary display through `ScreenCaptureKit` with `filter`
/// applied.
pub fn capture_primary_display_filtered(
	filter: AppFilter<'_>,
	deadline: Instant,
) -> Result<ScreenFrame, ScreenError> {
	// SAFETY: pure Core Graphics query for the active primary display id.
	let display_id = unsafe { CGMainDisplayID() };
	capture_display_filtered(display_id, filter, None, deadline)
}

/// Same rule as `capture.rs`: physical pixels / logical points, `1.0` when the
/// logical extent is not positive.
fn derive_scale(pixels: f64, logical: f64) -> f64 {
	if logical > 0.0 { pixels / logical } else { 1.0 }
}

const fn status_error(status: i32, os_code: i64) -> ScreenError {
	match status {
		SKC_SCK_UNAVAILABLE => ScreenError::Unavailable,
		SKC_SCK_CONTENT_FAILED => ScreenError::ContentFailed { os_code },
		SKC_SCK_DISPLAY_NOT_FOUND => ScreenError::DisplayNotFound,
		SKC_SCK_CAPTURE_FAILED => ScreenError::CaptureFailed { os_code },
		SKC_SCK_TIMEOUT => ScreenError::Timeout,
		SKC_SCK_CONTEXT_FAILED => ScreenError::ContextFailed,
		SKC_SCK_INVALID_ARGUMENT => ScreenError::InvalidArgument,
		other => ScreenError::Unknown(other),
	}
}

#[cfg(test)]
mod tests {
	use std::{
		process::{Child, Command},
		time::{Duration, Instant},
	};

	use super::{
		AppFilter, ScreenError, capture_primary_display_filtered, screen_capture_kit_available,
		status_error,
	};
	use crate::computer::capture::{current_display_descriptor, current_display_epoch};

	#[test]
	fn expired_deadline_times_out_without_capturing() {
		let past = Instant::now()
			.checked_sub(Duration::from_millis(1))
			.unwrap_or_else(Instant::now);
		let err = capture_primary_display_filtered(AppFilter::OnlyApps(&[]), past)
			.err()
			.expect("expired deadline must not capture");
		assert_eq!(err, ScreenError::Timeout);
	}

	#[test]
	fn native_status_codes_map_to_errors() {
		assert_eq!(status_error(1, 0), ScreenError::Unavailable);
		assert_eq!(status_error(2, -3801), ScreenError::ContentFailed { os_code: -3801 });
		assert_eq!(status_error(5, 0), ScreenError::Timeout);
		assert_eq!(status_error(99, 0), ScreenError::Unknown(99));
	}

	#[test]
	fn os_branch_selector_enforces_k5_contract() {
		use super::{CaptureBackend, parse_macos_major, select_capture_backend};
		assert_eq!(parse_macos_major("15.3.1"), 15);
		assert_eq!(parse_macos_major("13.6"), 13);
		assert_eq!(parse_macos_major(""), 0);

		// macOS 14+: always SCK.
		assert_eq!(select_capture_backend(14, true, false), Ok(CaptureBackend::ScreenCaptureKit));
		assert_eq!(select_capture_backend(15, false, true), Ok(CaptureBackend::ScreenCaptureKit));

		// macOS <14: legacy only for unfiltered display; otherwise unsupported.
		assert_eq!(select_capture_backend(13, true, false), Ok(CaptureBackend::LegacyCoreGraphics));
		assert_eq!(select_capture_backend(13, true, true), Err("COMPUTER_CAPTURE_UNSUPPORTED_OS"));
		assert_eq!(select_capture_backend(13, false, false), Err("COMPUTER_CAPTURE_UNSUPPORTED_OS"));
	}

	#[test]
	fn crop_rgba_handles_retina_and_negative_origin() {
		use super::{LogicalCrop, crop_rgba};
		use crate::computer::coords::NormalizedDisplay;
		// 20x10 physical px @ 2x scale = 10x5 logical pt at origin (-100, -50).
		let display = NormalizedDisplay::new(20, 10, 2.0, 2.0, -100.0, -50.0);
		let mut rgba = vec![0u8; 20 * 10 * 4];
		// Mark pixel (4, 2) (logical (-98, -49)) with red.
		let idx = (2 * 20 + 4) * 4;
		rgba[idx] = 255;
		rgba[idx + 3] = 255;

		let (cropped, cropped_disp) = crop_rgba(&rgba, 20, 10, &display, LogicalCrop {
			x:      -98.0,
			y:      -49.0,
			width:  3.0,
			height: 2.0,
		})
		.expect("valid crop");
		assert_eq!(cropped_disp.width_px, 6);
		assert_eq!(cropped_disp.height_px, 4);
		assert!((cropped_disp.origin_x - (-98.0)).abs() < 1e-6);
		assert!((cropped_disp.origin_y - (-49.0)).abs() < 1e-6);
		assert_eq!(cropped[0], 255);
		assert_eq!(cropped[3], 255);

		// Disjoint crop is rejected.
		assert!(
			crop_rgba(&rgba, 20, 10, &display, LogicalCrop {
				x:      50.0,
				y:      50.0,
				width:  10.0,
				height: 10.0,
			},)
			.is_err()
		);
	}

	/// Solid sRGB magenta window owned by a transient `osascript`
	/// process. Killed on drop.
	struct Fixture(Child);

	impl Drop for Fixture {
		fn drop(&mut self) {
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	/// Fixture rect in CoreGraphics global points (top-left origin).
	const FIXTURE_X: f64 = 120.0;
	const FIXTURE_Y: f64 = 160.0;
	const FIXTURE_W: f64 = 240.0;
	const FIXTURE_H: f64 = 160.0;

	fn spawn_fixture(primary_height_pt: f64, titled: bool) -> Fixture {
		let style = u8::from(titled);
		// Cocoa window frames use a bottom-left origin on the primary display.
		let cocoa_y = primary_height_pt - (FIXTURE_Y + FIXTURE_H);
		let script = format!(
			"ObjC.import('Cocoa');var app = \
			 $.NSApplication.sharedApplication;app.setActivationPolicy(1);var w = \
			 $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect({FIXTURE_X}, \
			 {cocoa_y}, {FIXTURE_W}, {FIXTURE_H}), {style}, 2, \
			 false);w.setBackgroundColor($.NSColor.colorWithSRGBRedGreenBlueAlpha(1, 0, 1, \
			 1));w.setOpaque(true);w.setHasShadow(false);w.setIgnoresMouseEvents(true);w.setLevel(3);\
			 w.orderFrontRegardless;app.performSelectorWithObjectAfterDelay('terminate:', null, \
			 30);app.run;"
		);
		let child = Command::new("/usr/bin/osascript")
			.args(["-l", "JavaScript", "-e", &script])
			.spawn()
			.expect("spawn osascript fixture");
		Fixture(child)
	}

	fn is_fixture_color(px: image::Rgba<u8>) -> bool {
		px[0] >= 230 && px[1] <= 30 && px[2] >= 230
	}

	/// Pixel bounding box `(min_x, min_y, max_x, max_y)` of fixture-colored
	/// pixels, or `None`.
	fn fixture_bounds(rgba: &image::RgbaImage) -> Option<(u32, u32, u32, u32)> {
		let mut bounds: Option<(u32, u32, u32, u32)> = None;
		for (x, y, px) in rgba.enumerate_pixels() {
			if is_fixture_color(*px) {
				bounds = Some(match bounds {
					None => (x, y, x, y),
					Some((x0, y0, x1, y1)) => (x0.min(x), y0.min(y), x1.max(x), y1.max(y)),
				});
			}
		}
		bounds
	}

	/// Stage 0 (a) probe. Only the fixture app (or no app at all) is ever
	/// captured, so no user window content enters the test; frames stay in
	/// memory and are never written to disk.
	///
	/// Checks: SCK descriptor equals the legacy descriptor and epoch, the epoch
	/// is stable across captures, the fixture lands at the pixel rect predicted
	/// by origin/scale, nothing outside it survives the include-only filter,
	/// and the fixture pixels vanish when every app is excluded.
	#[test]
	#[ignore = "live probe: macOS 14+, Screen Recording grant, shows a fixture window"]
	fn sck_filtered_capture_matches_descriptor_and_excludes_apps() {
		assert!(screen_capture_kit_available(), "ScreenCaptureKit path unavailable");

		let legacy = current_display_descriptor();
		let epoch_before = current_display_epoch();
		let primary_height_pt = f64::from(legacy.height_px) / legacy.scale_y;
		let fixture = spawn_fixture(primary_height_pt, false);
		let pid = i32::try_from(fixture.0.id()).expect("pid fits i32");
		let pids = [pid];

		let started = Instant::now();
		let (frame, bounds) = loop {
			let frame = capture_primary_display_filtered(
				AppFilter::OnlyApps(&pids),
				Instant::now() + Duration::from_secs(5),
			)
			.expect("fixture-only capture");
			let rgba = image::load_from_memory(&frame.png)
				.expect("png decodes")
				.to_rgba8();
			if let Some(bounds) = fixture_bounds(&rgba) {
				break (frame, bounds);
			}
			assert!(
				started.elapsed() < Duration::from_secs(10),
				"fixture never appeared (matched_apps={})",
				frame.matched_apps
			);
			std::thread::sleep(Duration::from_millis(250));
		};
		assert_eq!(frame.matched_apps, 1, "filter should match exactly the fixture app");

		assert_eq!(frame.display, legacy, "SCK descriptor differs from legacy descriptor");
		assert_eq!(frame.display_epoch, epoch_before);
		assert!((frame.point_pixel_scale - legacy.scale_x).abs() < 1e-6);

		let to_px_x = |pt: f64| (pt - legacy.origin_x) * legacy.scale_x;
		let to_px_y = |pt: f64| (pt - legacy.origin_y) * legacy.scale_y;
		let expected = (
			to_px_x(FIXTURE_X),
			to_px_y(FIXTURE_Y),
			to_px_x(FIXTURE_X + FIXTURE_W) - 1.0,
			to_px_y(FIXTURE_Y + FIXTURE_H) - 1.0,
		);
		let tolerance = 2.0 * legacy.scale_x.max(legacy.scale_y);
		let actual =
			(f64::from(bounds.0), f64::from(bounds.1), f64::from(bounds.2), f64::from(bounds.3));
		for (got, want) in [
			(actual.0, expected.0),
			(actual.1, expected.1),
			(actual.2, expected.2),
			(actual.3, expected.3),
		] {
			assert!(
				(got - want).abs() <= tolerance,
				"fixture bounds {actual:?} != expected {expected:?}"
			);
		}

		let excluded = capture_primary_display_filtered(
			AppFilter::OnlyApps(&[]),
			Instant::now() + Duration::from_secs(5),
		)
		.expect("exclude-all capture");
		assert_eq!(excluded.matched_apps, 0);
		assert_eq!(excluded.display, legacy);
		let excluded_rgba = image::load_from_memory(&excluded.png)
			.expect("png decodes")
			.to_rgba8();
		assert_eq!(fixture_bounds(&excluded_rgba), None, "excluded fixture pixels leaked");

		assert_eq!(current_display_epoch(), epoch_before, "display epoch changed during probe");
		drop(fixture);
	}

	#[test]
	#[ignore = "live: four extended displays, Screen Recording and Accessibility grants"]
	fn move_fixture_across_four_displays_and_restore() {
		use crate::computer::{ax, display, scope};

		let displays = display::list_displays();
		assert_eq!(displays.len(), 4);
		assert!(displays.iter().all(|d| !d.mirrored));
		let geometry: Vec<_> = displays.iter().map(scope::DisplayGeometry::from).collect();
		let primary = displays.iter().find(|d| d.main).unwrap();
		let fixture = spawn_fixture(primary.height_pt, true);
		let pid = i32::try_from(fixture.0.id()).unwrap();
		let deadline = Instant::now() + Duration::from_secs(5);
		let window = loop {
			if let Some(w) = ax::all_visible_windows().into_iter().find(|w| w.pid == pid) {
				break w;
			}
			assert!(Instant::now() < deadline, "fixture not visible");
			std::thread::sleep(Duration::from_millis(50));
		};
		let original = window.bounds;
		for d in displays.iter().filter(|d| !d.main).chain([primary]) {
			let (x, y) = if d.main {
				(original.x, original.y)
			} else {
				(d.origin_x + d.width_pt - original.width, d.origin_y + FIXTURE_Y)
			};
			assert!(
				ax::set_window_frame(pid, window.window_id, x, y, original.width, original.height)
					.expect("move only the fixture")
			);
			let deadline = Instant::now() + Duration::from_secs(5);
			loop {
				let bounds = ax::window_bounds_by_id(window.window_id).unwrap();
				if (bounds.x - x).abs() < 1.0 && (bounds.y - y).abs() < 1.0 {
					for target in &displays {
						assert_eq!(
							scope::window_in_scope(bounds, &geometry, &target.uuid),
							target.uuid == d.uuid
						);
					}
					break;
				}
				assert!(Instant::now() < deadline, "expected ({x},{y}), got {bounds:?}");
				std::thread::sleep(Duration::from_millis(50));
			}
			let frame = super::capture_display_filtered(
				d.display_id,
				AppFilter::OnlyApps(&[pid]),
				None,
				deadline,
			)
			.expect("fixture-only frame");
			assert_eq!(frame.matched_apps, 1);
			let rgba = image::load_from_memory(&frame.png).unwrap().to_rgba8();
			let (left, top, right, bottom) = fixture_bounds(&rgba).expect("fixture pixels");
			for (actual, expected) in [
				(left, (x - d.origin_x) * d.scale_x),
				(top, (y + original.height - FIXTURE_H - d.origin_y) * d.scale_y),
				(right + 1, (x + original.width - d.origin_x) * d.scale_x),
				(bottom + 1, (y + original.height - d.origin_y) * d.scale_y),
			] {
				assert!((f64::from(actual) - expected).abs() <= 2.0, "{actual} vs {expected}");
			}
			eprintln!("display {}: fixture at ({x},{y}), scale {}", d.index, d.scale_x);
		}
		assert_eq!(ax::window_bounds_by_id(window.window_id), Some(original));
	}
}
