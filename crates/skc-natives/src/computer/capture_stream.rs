//! In-memory live screen capture streams (macOS 14+, opt-in).
//!
//! # Contract (G001 ⑥)
//! - At most `MAX_STREAMS_PER_PROCESS` (2) active streams across the process;
//!   exceeding this returns `COMPUTER_STREAM_LIMIT`.
//! - Stores only the single latest PNG frame plus a compact 64-bit content hash
//!   in memory; never writes frames to disk.
//! - Auto-stops on `max_duration` (default 60 s, cap 300 s), explicit `stop`,
//!   owner shutdown, display scope switch/loss, or kill-switch suspension (K1).
//! - Frames are captured through `ScreenCaptureKit` with the caller's excluded
//!   app PIDs (plus any indicator helper PIDs) so excluded pixels never enter
//!   the buffer.

use std::{
	collections::HashMap,
	hash::{Hash, Hasher},
	sync::{
		Arc, LazyLock,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	thread,
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use parking_lot::Mutex;

use crate::computer::{
	coords::NormalizedDisplay,
	screen::{AppFilter, LogicalCrop, ScreenError, capture_display_filtered},
	supervisor::Supervisor,
};

pub const MAX_STREAMS_PER_PROCESS: usize = 2;
pub const DEFAULT_FPS: u32 = 2;
pub const MAX_FPS: u32 = 5;
pub const DEFAULT_MAX_DURATION_SECS: u32 = 60;
pub const MAX_DURATION_SECS: u32 = 300;

/// Latest buffered frame for one live stream.
#[derive(Debug, Clone)]
pub struct BufferedFrame {
	pub frame_seq:     u64,
	pub changed_at_ms: u64,
	pub hash:          u64,
	pub png:           Vec<u8>,
	pub display:       NormalizedDisplay,
	pub display_epoch: u64,
	pub capture_id:    u32,
}

/// Snapshot returned by `live_frame`.
#[derive(Debug, Clone)]
pub struct LiveFrameSnapshot {
	pub stream_id:      String,
	pub frame_seq:      u64,
	pub unchanged:      bool,
	pub frame:          Option<BufferedFrame>,
	pub active:         bool,
	pub stopped_reason: Option<String>,
}

/// Read-only status returned by `stream_status` for
/// `screen_stable`/`screen_changed`.
#[derive(Debug, Clone)]
pub struct LiveStreamStatus {
	pub stream_id:      String,
	pub frame_seq:      u64,
	pub changed_at_ms:  u64,
	pub active:         bool,
	pub stopped_reason: Option<String>,
}

struct StreamSlot {
	owner:     String,
	excluded:  Vec<String>,
	stop_flag: Arc<AtomicBool>,
	latest:    Arc<Mutex<StreamState>>,
}

#[derive(Default)]
struct StreamState {
	frame:          Option<BufferedFrame>,
	active:         bool,
	stopped_reason: Option<String>,
}

static NEXT_STREAM_ID: AtomicU64 = AtomicU64::new(1);
static STREAMS: LazyLock<Mutex<HashMap<String, StreamSlot>>> =
	LazyLock::new(|| Mutex::new(HashMap::new()));

fn now_ms() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Fast 64-bit content hash over sampled PNG bytes for change detection.
#[must_use]
pub fn frame_content_hash(bytes: &[u8]) -> u64 {
	let mut hasher = std::collections::hash_map::DefaultHasher::new();
	bytes.len().hash(&mut hasher);
	// Sample up to 4096 evenly-spaced bytes so hashing stays O(1) per frame.
	let step = (bytes.len() / 4096).max(1);
	for chunk in bytes.chunks(step) {
		if let Some(&b) = chunk.first() {
			b.hash(&mut hasher);
		}
	}
	hasher.finish()
}

/// Start a new live capture stream on a dedicated OS thread.
///
/// # Errors
/// Returns `COMPUTER_STREAM_LIMIT` when 2 streams are already active, or
/// `COMPUTER_UNAVAILABLE` if the worker thread cannot be spawned.
pub fn start(
	owner: String,
	display_id: u32,
	crop: Option<LogicalCrop>,
	fps: Option<u32>,
	max_duration_secs: Option<u32>,
	excluded: Vec<String>,
) -> Result<String, (&'static str, String)> {
	let fps = fps.unwrap_or(DEFAULT_FPS).clamp(1, MAX_FPS);
	let max_duration_secs = max_duration_secs
		.unwrap_or(DEFAULT_MAX_DURATION_SECS)
		.clamp(1, MAX_DURATION_SECS);
	let interval = Duration::from_millis((1000 / u64::from(fps)).max(100));
	let deadline = Instant::now() + Duration::from_secs(u64::from(max_duration_secs));

	let mut streams = STREAMS.lock();
	// Reap finished slots before enforcing the active stream limit.
	streams.retain(|_, slot| slot.latest.lock().active);
	if streams.len() >= MAX_STREAMS_PER_PROCESS {
		return Err((
			"COMPUTER_STREAM_LIMIT",
			format!("maximum of {MAX_STREAMS_PER_PROCESS} concurrent live streams reached"),
		));
	}

	let stream_id = format!("stream-{}", NEXT_STREAM_ID.fetch_add(1, Ordering::Relaxed));
	let stop_flag = Arc::new(AtomicBool::new(false));
	let latest = Arc::new(Mutex::new(StreamState {
		frame:          None,
		active:         true,
		stopped_reason: None,
	}));

	let thread_stop = Arc::clone(&stop_flag);
	let thread_state = Arc::clone(&latest);
	let thread_excluded = excluded.clone();
	let thread_name = format!("computer-{stream_id}");
	let spawn_res = thread::Builder::new().name(thread_name).spawn(move || {
		stream_loop(
			display_id,
			crop,
			interval,
			deadline,
			&thread_excluded,
			&thread_stop,
			&thread_state,
		);
	});
	if let Err(err) = spawn_res {
		return Err(("COMPUTER_UNAVAILABLE", format!("failed to spawn stream thread: {err}")));
	}

	streams.insert(stream_id.clone(), StreamSlot { owner, excluded, stop_flag, latest });
	Ok(stream_id)
}

fn stream_loop(
	display_id: u32,
	crop: Option<LogicalCrop>,
	interval: Duration,
	deadline: Instant,
	excluded: &[String],
	stop_flag: &AtomicBool,
	state: &Mutex<StreamState>,
) {
	let mut seq: u64 = 0;
	let mut last_hash: Option<u64> = None;
	let mut last_changed_ms = now_ms();

	let reason = loop {
		if stop_flag.load(Ordering::Acquire) {
			break "stopped".to_string();
		}
		if Supervisor::global().is_suspended() {
			break "COMPUTER_SUSPENDED".to_string();
		}
		let now = Instant::now();
		if now >= deadline {
			break "expired".to_string();
		}

		// Re-evaluate excluded PIDs on every frame so newly launched or unhidden
		// excluded apps and active indicator helpers are never captured (K6).
		let mut excluded_pids = crate::computer::ax::running_pids_matching_exclusions(excluded);
		excluded_pids.extend(crate::computer::indicator::live_indicator_pids());
		excluded_pids.sort_unstable();
		excluded_pids.dedup();

		let frame_deadline = (now + Duration::from_secs(3)).min(deadline);
		match capture_display_filtered(
			display_id,
			AppFilter::ExceptApps(&excluded_pids),
			crop,
			frame_deadline,
		) {
			Ok(captured) => {
				let hash = frame_content_hash(&captured.png);
				let ts = now_ms();
				if last_hash != Some(hash) {
					last_hash = Some(hash);
					last_changed_ms = ts;
					seq += 1;
				}
				let mut guard = state.lock();
				guard.frame = Some(BufferedFrame {
					frame_seq: seq,
					changed_at_ms: last_changed_ms,
					hash,
					png: captured.png,
					display: captured.display,
					display_epoch: captured.display_epoch,
					capture_id: captured.capture_id,
				});
			},
			Err(ScreenError::ContentFailed { .. }) => {
				break "COMPUTER_PERMISSION_REQUIRED".to_string();
			},
			Err(ScreenError::DisplayNotFound) => {
				break "COMPUTER_DISPLAY_SCOPE_LOST".to_string();
			},
			Err(ScreenError::Timeout) => {
				if Instant::now() >= deadline {
					break "expired".to_string();
				}
			},
			Err(ScreenError::Unavailable) => {
				break "COMPUTER_CAPTURE_UNSUPPORTED_OS".to_string();
			},
			Err(_) => {
				// Transient capture error; retry on next tick unless stopped.
			},
		}

		let sleep_end = (Instant::now() + interval).min(deadline);
		while Instant::now() < sleep_end {
			if stop_flag.load(Ordering::Acquire) || Supervisor::global().is_suspended() {
				break;
			}
			thread::sleep(
				Duration::from_millis(25).min(sleep_end.saturating_duration_since(Instant::now())),
			);
		}
	};

	let mut guard = state.lock();
	guard.active = false;
	guard.stopped_reason = Some(reason);
}

/// Read the latest frame from `stream_id` owned by `owner`.
/// If `excluded` is provided and differs from the stream's policy, invalidates
/// and stops the stream immediately (`COMPUTER_APP_EXCLUDED`).
pub fn latest_frame(
	owner: &str,
	stream_id: &str,
	since_seq: Option<u64>,
	excluded: Option<&[String]>,
) -> Result<LiveFrameSnapshot, (&'static str, String)> {
	let mut streams = STREAMS.lock();
	let Some(slot) = streams.get(stream_id) else {
		return Err(("COMPUTER_STREAM_UNAVAILABLE", format!("unknown stream '{stream_id}'")));
	};
	if slot.owner != owner {
		return Err((
			"COMPUTER_STREAM_UNAVAILABLE",
			format!("stream '{stream_id}' is not owned by caller"),
		));
	}
	if let Some(req_excluded) = excluded
		&& !req_excluded
			.iter()
			.all(|entry| slot.excluded.contains(entry))
	{
		if let Some(removed) = streams.remove(stream_id) {
			removed.stop_flag.store(true, Ordering::Release);
			let mut st = removed.latest.lock();
			st.active = false;
			st.stopped_reason = Some("COMPUTER_APP_EXCLUDED".to_string());
		}
		return Err((
			"COMPUTER_APP_EXCLUDED",
			"exclusion policy changed; live stream invalidated".to_string(),
		));
	}
	let guard = slot.latest.lock();
	let frame_seq = guard.frame.as_ref().map_or(0, |f| f.frame_seq);
	let unchanged = since_seq.is_some_and(|s| frame_seq <= s);
	Ok(LiveFrameSnapshot {
		stream_id: stream_id.to_string(),
		frame_seq,
		unchanged,
		frame: if unchanged { None } else { guard.frame.clone() },
		active: guard.active,
		stopped_reason: guard.stopped_reason.clone(),
	})
}

/// Read status metadata (without PNG bytes) for `screen_stable` /
/// `screen_changed`. Invalidates the stream if `excluded` changed.
pub fn status(
	owner: &str,
	stream_id: &str,
	excluded: Option<&[String]>,
) -> Result<LiveStreamStatus, (&'static str, String)> {
	let mut streams = STREAMS.lock();
	let Some(slot) = streams.get(stream_id) else {
		return Err(("COMPUTER_STREAM_UNAVAILABLE", format!("unknown stream '{stream_id}'")));
	};
	if slot.owner != owner {
		return Err((
			"COMPUTER_STREAM_UNAVAILABLE",
			format!("stream '{stream_id}' is not owned by caller"),
		));
	}
	if let Some(req_excluded) = excluded
		&& !req_excluded
			.iter()
			.all(|entry| slot.excluded.contains(entry))
	{
		if let Some(removed) = streams.remove(stream_id) {
			removed.stop_flag.store(true, Ordering::Release);
			let mut st = removed.latest.lock();
			st.active = false;
			st.stopped_reason = Some("COMPUTER_APP_EXCLUDED".to_string());
		}
		return Err((
			"COMPUTER_APP_EXCLUDED",
			"exclusion policy changed; live stream invalidated".to_string(),
		));
	}
	let guard = slot.latest.lock();
	Ok(LiveStreamStatus {
		stream_id:      stream_id.to_string(),
		frame_seq:      guard.frame.as_ref().map_or(0, |f| f.frame_seq),
		changed_at_ms:  guard.frame.as_ref().map_or(0, |f| f.changed_at_ms),
		active:         guard.active,
		stopped_reason: guard.stopped_reason.clone(),
	})
}

/// Stop one stream owned by `owner`. Returns true if it existed.
pub fn stop(owner: &str, stream_id: &str) -> bool {
	let mut streams = STREAMS.lock();
	if let Some(slot) = streams.get(stream_id)
		&& slot.owner == owner
	{
		slot.stop_flag.store(true, Ordering::Release);
		slot.latest.lock().active = false;
		streams.remove(stream_id);
		return true;
	}
	false
}

/// Stop all streams owned by `owner` (called on `agent_end` / `shutdown`).
pub fn stop_owner(owner: &str) -> usize {
	let mut streams = STREAMS.lock();
	let ids: Vec<String> = streams
		.iter()
		.filter(|(_, slot)| slot.owner == owner)
		.map(|(id, _)| id.clone())
		.collect();
	for id in &ids {
		if let Some(slot) = streams.remove(id) {
			slot.stop_flag.store(true, Ordering::Release);
			slot.latest.lock().active = false;
		}
	}
	ids.len()
}

/// Stop every stream in the process (called by K1 cleanup worker and scope
/// switch).
pub fn stop_all() -> usize {
	let mut streams = STREAMS.lock();
	let count = streams.len();
	for (_, slot) in streams.drain() {
		slot.stop_flag.store(true, Ordering::Release);
		let mut st = slot.latest.lock();
		st.active = false;
		if st.stopped_reason.is_none() {
			st.stopped_reason = Some("stopped".to_string());
		}
	}
	count
}

/// Number of currently active streams across the process.
#[must_use]
pub fn active_count() -> usize {
	let streams = STREAMS.lock();
	streams.values().filter(|s| s.latest.lock().active).count()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn content_hash_detects_changes_deterministically() {
		let a = vec![1u8; 8192];
		let b = vec![2u8; 8192];
		assert_eq!(frame_content_hash(&a), frame_content_hash(&a));
		assert_ne!(frame_content_hash(&a), frame_content_hash(&b));
	}

	#[test]
	fn stream_registry_enforces_limit_since_seq_and_stop_all() {
		stop_all();
		let mut streams = STREAMS.lock();
		for idx in 1..=MAX_STREAMS_PER_PROCESS {
			let id = format!("test-stream-{idx}");
			let state = Arc::new(Mutex::new(StreamState {
				frame:          Some(BufferedFrame {
					frame_seq:     3,
					changed_at_ms: 1000,
					hash:          99,
					png:           vec![1, 2, 3],
					display:       NormalizedDisplay::new(10, 10, 1.0, 1.0, 0.0, 0.0),
					display_epoch: 7,
					capture_id:    1,
				}),
				active:         true,
				stopped_reason: None,
			}));
			streams.insert(id, StreamSlot {
				owner:     "owner-a".to_string(),
				excluded:  vec!["com.example.secret".to_string()],
				stop_flag: Arc::new(AtomicBool::new(false)),
				latest:    state,
			});
		}
		drop(streams);

		assert_eq!(active_count(), MAX_STREAMS_PER_PROCESS);

		// 3rd stream hits COMPUTER_STREAM_LIMIT.
		let err = start("owner-a".into(), 1, None, Some(2), Some(10), vec![]).unwrap_err();
		assert_eq!(err.0, "COMPUTER_STREAM_LIMIT");

		// since_seq >= current seq yields unchanged=true and no PNG bytes.
		let policy = vec!["com.example.secret".to_string()];
		let same = latest_frame("owner-a", "test-stream-1", Some(3), Some(&policy)).expect("frame");
		assert!(same.unchanged);
		assert!(same.frame.is_none());

		let newer = latest_frame("owner-a", "test-stream-1", Some(2), Some(&policy)).expect("frame");
		assert!(!newer.unchanged);
		assert!(newer.frame.is_some());

		// Wrong owner is refused.
		assert!(latest_frame("owner-b", "test-stream-1", None, Some(&policy)).is_err());

		// Policy change invalidates and stops the stream with COMPUTER_APP_EXCLUDED.
		let changed = vec!["com.example.secret".to_string(), "com.example.other".to_string()];
		let invalidated = latest_frame("owner-a", "test-stream-2", None, Some(&changed)).unwrap_err();
		assert_eq!(invalidated.0, "COMPUTER_APP_EXCLUDED");

		// stop_all clears remaining streams.
		assert_eq!(stop_all(), MAX_STREAMS_PER_PROCESS - 1);
		assert_eq!(active_count(), 0);
	}
}
