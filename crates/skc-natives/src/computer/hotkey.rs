//! Global kill-switch and human-takeover event-tap listener (macOS).
//!
//! Runs a listen-only `CGEventTap` on a dedicated thread that owns its own
//! `CFRunLoop`. Every observed event passes through [`InputArbiter`]:
//! - Events tagged with [`SKC_EVENT_USER_DATA`] (posted by SKC itself) are
//!   ignored.
//! - `Control+Option+Command+Escape` OR pressing `Escape` twice within 1 second
//!   latches global [`Supervisor`] suspension in EVERY mode (`drive` and
//!   `background`).
//! - Human mouse/keyboard input while a `drive`-mode action is in flight
//!   triggers [`Supervisor::trigger_user_takeover`] immediately so the user's
//!   input always wins.
//! - `kCGEventTapDisabledByTimeout` / `kCGEventTapDisabledByUserInput`
//!   re-enables the tap automatically.
//! - A kill-switch stop only latches the supervisor and `unpark`s the
//!   `computer-cleanup` worker; the worker (not the tap callback) releases
//!   every lease, so cleanup runs even while the JS thread is blocked.

use std::{
	ffi::c_void,
	sync::{
		Mutex, OnceLock,
		atomic::{AtomicBool, AtomicPtr, Ordering},
	},
	thread::{self, Thread},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use super::{
	arbiter::{ArbiterDecision, InputArbiter, ObservedInput, ObservedInputKind},
	lease,
	supervisor::Supervisor,
};

#[repr(C)]
#[derive(Clone, Copy)]
struct CgPoint {
	x: f64,
	y: f64,
}

type CfMachPortRef = *mut c_void;
type CfRunLoopSourceRef = *mut c_void;
type CfRunLoopRef = *const c_void;
type CfAllocatorRef = *const c_void;
type CfStringRef = *const c_void;
type CgEventRef = *mut c_void;
type CgEventTapProxy = *mut c_void;
type CgEventTapCallBack = extern "C" fn(
	proxy: CgEventTapProxy,
	event_type: u32,
	event: CgEventRef,
	user_info: *mut c_void,
) -> CgEventRef;

// CGEventTap placement/options/location.
const SESSION_EVENT_TAP: u32 = 1; // kCGSessionEventTap
const HEAD_INSERT: u32 = 0; // kCGHeadInsertEventTap
const LISTEN_ONLY: u32 = 1; // kCGEventTapOptionListenOnly

// Observed CGEventType values.
const EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const EVENT_MOUSE_MOVED: u32 = 5;
const EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
const EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
const EVENT_KEY_DOWN: u32 = 10;
const EVENT_FLAGS_CHANGED: u32 = 12;
const EVENT_SCROLL_WHEEL: u32 = 22;
const EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;
const EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xffff_fffe;
const EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xffff_ffff;

const KEYCODE_FIELD: u32 = 9; // kCGKeyboardEventKeycode
const USER_DATA_FIELD: u32 = 42; // kCGEventSourceUserData

const OBSERVED_EVENTS_MASK: u64 = (1 << EVENT_KEY_DOWN)
	| (1 << EVENT_FLAGS_CHANGED)
	| (1 << EVENT_LEFT_MOUSE_DOWN)
	| (1 << EVENT_RIGHT_MOUSE_DOWN)
	| (1 << EVENT_OTHER_MOUSE_DOWN)
	| (1 << EVENT_MOUSE_MOVED)
	| (1 << EVENT_LEFT_MOUSE_DRAGGED)
	| (1 << EVENT_RIGHT_MOUSE_DRAGGED)
	| (1 << EVENT_OTHER_MOUSE_DRAGGED)
	| (1 << EVENT_SCROLL_WHEEL);

const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(500);
const RUN_LOOP_TIMED_OUT: i32 = 3;
const RUN_LOOP_HANDLED_SOURCE: i32 = 4;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	fn CGEventTapCreate(
		tap: u32,
		place: u32,
		options: u32,
		events_of_interest: u64,
		callback: CgEventTapCallBack,
		user_info: *mut c_void,
	) -> CfMachPortRef;
	fn CGEventTapEnable(tap: CfMachPortRef, enable: bool);
	fn CGEventTapIsEnabled(tap: CfMachPortRef) -> bool;
	fn CGEventGetIntegerValueField(event: CgEventRef, field: u32) -> i64;
	fn CGEventGetFlags(event: CgEventRef) -> u64;
	fn CGEventGetLocation(event: CgEventRef) -> CgPoint;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
	static kCFRunLoopCommonModes: CfStringRef;
	static kCFRunLoopDefaultMode: CfStringRef;
	fn CFMachPortCreateRunLoopSource(
		allocator: CfAllocatorRef,
		port: CfMachPortRef,
		order: isize,
	) -> CfRunLoopSourceRef;
	fn CFRunLoopGetCurrent() -> CfRunLoopRef;
	fn CFRunLoopAddSource(rl: CfRunLoopRef, source: CfRunLoopSourceRef, mode: CfStringRef);
	fn CFRunLoopRunInMode(mode: CfStringRef, seconds: f64, return_after_source_handled: bool)
	-> i32;
	fn CFRelease(cf: *const c_void);
}

const fn run_loop_result_allows_heartbeat(run_loop_result: i32) -> bool {
	matches!(run_loop_result, RUN_LOOP_TIMED_OUT | RUN_LOOP_HANDLED_SOURCE)
}

fn now_ms() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn global_arbiter() -> &'static Mutex<InputArbiter> {
	static ARBITER: OnceLock<Mutex<InputArbiter>> = OnceLock::new();
	ARBITER.get_or_init(|| Mutex::new(InputArbiter::new()))
}

const fn map_event_kind(event_type: u32) -> Option<ObservedInputKind> {
	match event_type {
		EVENT_KEY_DOWN => Some(ObservedInputKind::KeyDown),
		EVENT_FLAGS_CHANGED => Some(ObservedInputKind::FlagsChanged),
		EVENT_LEFT_MOUSE_DOWN | EVENT_RIGHT_MOUSE_DOWN | EVENT_OTHER_MOUSE_DOWN => {
			Some(ObservedInputKind::MouseDown)
		},
		EVENT_MOUSE_MOVED => Some(ObservedInputKind::MouseMove),
		EVENT_LEFT_MOUSE_DRAGGED | EVENT_RIGHT_MOUSE_DRAGGED | EVENT_OTHER_MOUSE_DRAGGED => {
			Some(ObservedInputKind::MouseDrag)
		},
		EVENT_SCROLL_WHEEL => Some(ObservedInputKind::Scroll),
		_ => None,
	}
}

extern "C" fn tap_callback(
	_proxy: CgEventTapProxy,
	event_type: u32,
	event: CgEventRef,
	user_info: *mut c_void,
) -> CgEventRef {
	if matches!(event_type, EVENT_TAP_DISABLED_BY_TIMEOUT | EVENT_TAP_DISABLED_BY_USER_INPUT) {
		if !user_info.is_null() {
			// SAFETY: `user_info` points to an `AtomicPtr<c_void>` owned by
			// `run_listener` for the entire lifetime of the tap.
			unsafe {
				let tap_ptr = (*(user_info.cast::<AtomicPtr<c_void>>())).load(Ordering::SeqCst);
				if !tap_ptr.is_null() {
					CGEventTapEnable(tap_ptr, true);
				}
			}
		}
		return event;
	}

	if !event.is_null()
		&& let Some(kind) = map_event_kind(event_type)
	{
		// SAFETY: `event` is a valid CGEvent provided by the tap for this callback;
		// we only read fields and return it untouched.
		let (keycode, flags, user_data, point) = unsafe {
			let keycode = if kind == ObservedInputKind::KeyDown {
				Some(CGEventGetIntegerValueField(event, KEYCODE_FIELD))
			} else {
				None
			};
			let flags = CGEventGetFlags(event);
			let user_data = CGEventGetIntegerValueField(event, USER_DATA_FIELD);
			let point = if matches!(
				kind,
				ObservedInputKind::MouseDown
					| ObservedInputKind::MouseMove
					| ObservedInputKind::MouseDrag
					| ObservedInputKind::Scroll
			) {
				let loc = CGEventGetLocation(event);
				(Some(loc.x), Some(loc.y))
			} else {
				(None, None)
			};
			(keycode, flags, user_data, point)
		};

		let observed = ObservedInput {
			kind,
			keycode,
			flags,
			user_data,
			time_ms: now_ms(),
			x: point.0,
			y: point.1,
		};
		let sup = Supervisor::global();
		let decision = global_arbiter()
			.lock()
			.map_or(ArbiterDecision::Ignore, |mut arbiter| {
				arbiter.observe(observed, sup.is_drive_busy(), sup.pointer_tolerance())
			});

		match decision {
			ArbiterDecision::Ignore => {},
			ArbiterDecision::KillHotkey => {
				sup.trigger_stop();
				wake_cleanup_worker();
			},
			ArbiterDecision::KillDoubleEscape => {
				sup.trigger_double_escape();
				wake_cleanup_worker();
			},
			ArbiterDecision::UserTakeover => {
				sup.trigger_user_takeover();
				wake_cleanup_worker();
			},
		}
	}
	// Listen-only: pass the event through untouched.
	event
}

struct ListenerLifecycle {
	running: AtomicBool,
}

struct RunningGuard<'a> {
	lifecycle:  &'a ListenerLifecycle,
	supervisor: &'a Supervisor,
}

impl Drop for RunningGuard<'_> {
	fn drop(&mut self) {
		self.supervisor.set_hotkey_live(false);
		self.lifecycle.running.store(false, Ordering::SeqCst);
	}
}

impl ListenerLifecycle {
	const fn new() -> Self {
		Self { running: AtomicBool::new(false) }
	}

	fn ensure_started<'a, F>(
		&'a self,
		supervisor: &'a Supervisor,
		timeout: Duration,
		spawn: F,
	) -> bool
	where
		F: FnOnce(RunningGuard<'a>) -> bool,
	{
		let status = supervisor.status();
		if status.hotkey_live && status.heartbeat_fresh {
			return true;
		}
		if self
			.running
			.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
			.is_ok()
		{
			let guard = RunningGuard { lifecycle: self, supervisor };
			if !spawn(guard) {
				return false;
			}
		}
		self.wait_until_live(supervisor, timeout)
	}

	fn wait_until_live(&self, supervisor: &Supervisor, timeout: Duration) -> bool {
		let deadline = Instant::now() + timeout;
		loop {
			let status = supervisor.status();
			if status.hotkey_live && status.heartbeat_fresh {
				return true;
			}
			if !self.running.load(Ordering::SeqCst) {
				return false;
			}
			if Instant::now() >= deadline {
				return false;
			}
			thread::sleep(Duration::from_millis(20));
		}
	}
}

static LISTENER_LIFECYCLE: ListenerLifecycle = ListenerLifecycle::new();

static CLEANUP_WORKER: OnceLock<Thread> = OnceLock::new();

/// Wake the cleanup worker. Non-blocking; safe from the tap callback.
fn wake_cleanup_worker() {
	if let Some(worker) = CLEANUP_WORKER.get() {
		worker.unpark();
	}
}

/// Spawn the `computer-cleanup` worker once. Returns false when it cannot be
/// spawned so [`start`] fails closed (no live listener, so no input).
fn ensure_cleanup_worker() -> bool {
	static SPAWN: Mutex<()> = Mutex::new(());
	if CLEANUP_WORKER.get().is_some() {
		return true;
	}
	let Ok(_spawning) = SPAWN.lock() else {
		return false;
	};
	if CLEANUP_WORKER.get().is_some() {
		return true;
	}
	thread::Builder::new()
		.name("computer-cleanup".into())
		.spawn(cleanup_loop)
		.map(|handle| {
			let _ = CLEANUP_WORKER.set(handle.thread().clone());
		})
		.is_ok()
}

/// Park until woken; on a latched kill-switch stop, run K1 cleanup steps 1–4:
/// release every lease, stop all live capture streams, clear overlay
/// indicators, and restore + tear down any active virtual display. Spurious
/// wakeups are harmless.
fn cleanup_loop() {
	loop {
		thread::park();
		let sup = Supervisor::global();
		if sup.is_suspended() {
			lease::clear(None, true);
			crate::computer::capture_stream::stop_all();
			crate::computer::indicator::clear_for_kill_switch();
			let _ = crate::computer::virtual_display::teardown_on_kill_switch();
		} else if sup.is_user_takeover() {
			crate::computer::indicator::sync();
		}
	}
}

/// Clear transient double-escape timing and pointer-motion samples in the
/// global arbiter during a user-only supervisor reset.
pub fn reset_arbiter() {
	if let Ok(mut arbiter) = global_arbiter().lock() {
		arbiter.reset();
	}
}

/// Ensure the global hotkey/input-arbitration listener is running (idempotent
/// while live, retryable after permission grants or unexpected tap exits).
///
/// Spawns a dedicated `CFRunLoop` thread when no listener is active; on
/// successful tap creation the supervisor's stop path is marked live. Returns
/// whether the listener is (now) live.
pub fn start() -> bool {
	if !ensure_cleanup_worker() {
		return false;
	}
	LISTENER_LIFECYCLE.ensure_started(Supervisor::global(), Duration::from_secs(1), |guard| {
		thread::Builder::new()
			.name("computer-killswitch".into())
			.spawn(move || run_listener(guard))
			.is_ok()
	})
}

fn run_listener(_guard: RunningGuard<'static>) {
	// SAFETY: a listen-only session tap observing keyboard and pointer events;
	// `tap_slot` stays heap-pinned for the full run-loop lifetime so
	// `tap_callback` can atomically read and re-enable the tap on timeout.
	unsafe {
		let tap_slot = Box::new(AtomicPtr::new(std::ptr::null_mut()));
		let tap = CGEventTapCreate(
			SESSION_EVENT_TAP,
			HEAD_INSERT,
			LISTEN_ONLY,
			OBSERVED_EVENTS_MASK,
			tap_callback,
			(&raw const *tap_slot).cast_mut().cast::<c_void>(),
		);
		if tap.is_null() {
			Supervisor::global().set_hotkey_live(false);
			return;
		}
		tap_slot.store(tap, Ordering::SeqCst);
		let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
		if source.is_null() {
			CFRelease(tap.cast_const());
			Supervisor::global().set_hotkey_live(false);
			return;
		}
		CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
		CGEventTapEnable(tap, true);
		if !CGEventTapIsEnabled(tap) {
			Supervisor::global().set_hotkey_live(false);
			CFRelease(source.cast_const());
			CFRelease(tap.cast_const());
			return;
		}
		Supervisor::global().set_hotkey_live(true);

		loop {
			let result =
				CFRunLoopRunInMode(kCFRunLoopDefaultMode, HEARTBEAT_INTERVAL.as_secs_f64(), false);
			if !listener_step_is_live(tap, result) {
				break;
			}
			Supervisor::global().heartbeat();
		}

		// If the run loop exits, the tap is disabled/dead, or stepping returns an
		// unexpected status, fail closed before releasing listener-owned handles.
		Supervisor::global().set_hotkey_live(false);
		CFRelease(source.cast_const());
		CFRelease(tap.cast_const());
	}
}

fn listener_step_is_live(tap: CfMachPortRef, run_loop_result: i32) -> bool {
	run_loop_result_allows_heartbeat(run_loop_result) &&
		// SAFETY: called only by the listener thread while it owns a valid event tap.
		unsafe { CGEventTapIsEnabled(tap) }
}

#[cfg(test)]
mod tests {
	use std::{
		sync::atomic::{AtomicUsize, Ordering},
		thread,
		time::{Duration, Instant},
	};

	use super::{
		HEARTBEAT_INTERVAL, ListenerLifecycle, RUN_LOOP_HANDLED_SOURCE, RUN_LOOP_TIMED_OUT,
		run_loop_result_allows_heartbeat,
	};
	use crate::computer::{
		arbiter::{ESCAPE_KEYCODE as HOTKEY_KEYCODE, HOTKEY_MODS, matches_hotkey},
		supervisor::{HEARTBEAT_FRESH_MS, Supervisor},
	};

	#[test]
	fn matches_only_the_full_hotkey_combo() {
		assert!(matches_hotkey(HOTKEY_KEYCODE, HOTKEY_MODS));
		assert!(matches_hotkey(HOTKEY_KEYCODE, HOTKEY_MODS | 0x1)); // extra bits ok
		assert!(!matches_hotkey(HOTKEY_KEYCODE, 0)); // no modifiers
		assert!(!matches_hotkey(HOTKEY_KEYCODE, 0x0004_0000)); // only control
		assert!(!matches_hotkey(0, HOTKEY_MODS)); // wrong key
	}

	#[test]
	fn recurring_idle_heartbeat_keeps_supervisor_fresh_beyond_freshness_window() {
		let interval_ms = u64::try_from(HEARTBEAT_INTERVAL.as_millis()).unwrap_or(u64::MAX);
		assert!(interval_ms < HEARTBEAT_FRESH_MS);

		let supervisor = Supervisor::new();
		supervisor.set_hotkey_live(true);
		let mut now_ms = 10_000;
		let deadline_ms = now_ms + HEARTBEAT_FRESH_MS + interval_ms;
		while now_ms <= deadline_ms {
			supervisor.heartbeat_at(now_ms);
			assert!(supervisor.status_at(now_ms).input_allowed());
			now_ms += interval_ms;
		}
	}

	#[test]
	fn only_active_run_loop_steps_keep_listener_live() {
		assert!(run_loop_result_allows_heartbeat(RUN_LOOP_TIMED_OUT));
		assert!(run_loop_result_allows_heartbeat(RUN_LOOP_HANDLED_SOURCE));
		assert!(!run_loop_result_allows_heartbeat(1)); // kCFRunLoopRunFinished
		assert!(!run_loop_result_allows_heartbeat(2)); // kCFRunLoopRunStopped
		assert!(!run_loop_result_allows_heartbeat(0)); // unexpected/unknown status
	}

	#[test]
	fn listener_lifecycle_retries_after_initial_failure_and_unexpected_exit() {
		let lifecycle = ListenerLifecycle::new();
		let supervisor = Supervisor::new();
		let spawns = AtomicUsize::new(0);

		// First attempt fails immediately (e.g., Accessibility not yet granted).
		// Must return promptly without blocking for the full timeout.
		let started = Instant::now();
		let first = lifecycle.ensure_started(&supervisor, Duration::from_secs(1), |guard| {
			spawns.fetch_add(1, Ordering::SeqCst);
			drop(guard);
			true
		});
		assert!(!first);
		assert!(started.elapsed() < Duration::from_millis(250));
		assert_eq!(spawns.load(Ordering::SeqCst), 1);

		// Second attempt succeeds after permissions are granted.
		let mut active_guard = None;
		let second = lifecycle.ensure_started(&supervisor, Duration::from_millis(200), |guard| {
			spawns.fetch_add(1, Ordering::SeqCst);
			supervisor.set_hotkey_live(true);
			active_guard = Some(guard);
			true
		});
		assert!(second);
		assert_eq!(spawns.load(Ordering::SeqCst), 2);

		// Already-live fast path does not spawn a duplicate listener.
		let third = lifecycle.ensure_started(&supervisor, Duration::from_millis(200), |_guard| {
			spawns.fetch_add(1, Ordering::SeqCst);
			true
		});
		assert!(third);
		assert_eq!(spawns.load(Ordering::SeqCst), 2);

		// Dropping the running guard simulates an unexpected tap/run-loop exit.
		drop(active_guard);
		assert!(!supervisor.status().hotkey_live);

		// Next start spawns a fresh listener on a background thread and restores
		// liveness.
		let sup_ref = &supervisor;
		let (stop_tx, stop_rx) = std::sync::mpsc::channel();
		let fourth = thread::scope(|scope| {
			let live = lifecycle.ensure_started(sup_ref, Duration::from_millis(300), |guard| {
				spawns.fetch_add(1, Ordering::SeqCst);
				scope.spawn(move || {
					sup_ref.set_hotkey_live(true);
					let _ = stop_rx.recv();
					drop(guard);
				});
				true
			});
			let _ = stop_tx.send(());
			live
		});
		assert!(fourth);
		assert_eq!(spawns.load(Ordering::SeqCst), 3);
		assert!(!supervisor.status().hotkey_live);
	}
}

#[cfg(all(test, target_os = "macos"))]
mod live_tests {
	use std::{ffi::c_void, thread, time::Duration};

	use super::start;
	use crate::computer::{
		arbiter::{ESCAPE_KEYCODE as HOTKEY_KEYCODE, HOTKEY_MODS},
		permissions::accessibility_granted,
		supervisor::Supervisor,
	};

	type CgEventSourceRef = *mut c_void;
	type CgEventRef = *mut c_void;

	#[link(name = "CoreGraphics", kind = "framework")]
	unsafe extern "C" {
		fn CGEventSourceCreate(state_id: u32) -> CgEventSourceRef;
		fn CGEventCreateKeyboardEvent(
			source: CgEventSourceRef,
			keycode: u16,
			key_down: bool,
		) -> CgEventRef;
		fn CGEventSetFlags(event: CgEventRef, flags: u64);
		fn CGEventPost(tap: u32, event: CgEventRef);
		fn CFRelease(cf: *const c_void);
	}

	fn post_hotkey() {
		// SAFETY: creates, flags, posts, and releases a synthetic key event.
		unsafe {
			let source = CGEventSourceCreate(0);
			for down in [true, false] {
				let event = CGEventCreateKeyboardEvent(source, HOTKEY_KEYCODE as u16, down);
				if event.is_null() {
					continue;
				}
				CGEventSetFlags(event, HOTKEY_MODS);
				CGEventPost(0, event);
				CFRelease(event.cast_const());
			}
			if !source.is_null() {
				CFRelease(source.cast_const());
			}
		}
	}

	/// Starts the listener and posts a synthetic hotkey, proving the tap latches
	/// the supervisor. Requires Accessibility/Input-Monitoring; ignored by
	/// default.
	#[test]
	#[ignore = "starts a global event tap and posts a synthetic hotkey; needs macOS + grants"]
	fn synthetic_hotkey_triggers_stop() {
		assert!(accessibility_granted(), "Accessibility must be granted");
		let live = start();
		assert!(live, "hotkey listener should report live (tap created)");

		Supervisor::global().reset();
		assert!(!Supervisor::global().is_suspended());

		post_hotkey();
		// Give the tap callback time to fire on its run-loop thread.
		for _ in 0..50 {
			if Supervisor::global().is_suspended() {
				break;
			}
			thread::sleep(Duration::from_millis(20));
		}
		assert!(Supervisor::global().is_suspended(), "synthetic hotkey should latch trigger_stop");
		Supervisor::global().reset();
	}
}
