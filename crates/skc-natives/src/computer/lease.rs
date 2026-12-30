//! Cross-process computer-use leases (plan K2).
//!
//! A lease is a non-blocking `flock` on `<root>/<key>.lock` whose fd stays open
//! while any in-process claim needs it. There is no TTL, heartbeat or PID
//! comparison: a live holder is never evicted, and the kernel drops the lock
//! when the holding process dies (including `kill -9`).
//!
//! Keys: `app-<xxh64(app id)>`, `win-<pid>-<CGWindowID>`, `drive`.
//! - app claim    = exclusive app lock
//! - window claim = shared app lock + exclusive window lock (other windows of
//!   the same app stay claimable; a whole-app claim conflicts)
//! - drive claim  = exclusive `drive` lock only
//!
//! One process holds one kernel lock per key, shared by all of its sessions, so
//! an in-process owner map applies the same rules between sessions (`owner`).
//! Every `acquire` returns its own claim id; overlapping claims of one owner
//! share the fd and stay independently releasable.
//!
//! [`reserve`] covers a commit's or pre-prompt claim's [`Need`]s: it reuses any
//! live covering claim of the owner (explicit or automatic) and takes new
//! automatic claims for the rest, releasing only those on failure (RAII
//! [`Reservation`]). [`validate_all`] checks confirm/lane leases without ever
//! acquiring.
//!
//! Lock root: a `0700` directory `skc-computer-leases-<euid>` inside the
//! per-user OS temp dir (`_CS_DARWIN_USER_TEMP_DIR` on macOS, `temp_dir()`
//! elsewhere), independent of project and agent dir. A wrong owner, loose mode
//! or symlink fails closed with [`LEASE_UNAVAILABLE`].
//!
//! Lock files are unlinked only by a process holding them exclusively; an
//! acquirer re-checks after locking that the path still names its inode, so a
//! release racing an open never splits one key across two inodes.

use std::{
	collections::HashMap,
	sync::{
		LazyLock,
		atomic::{AtomicU64, Ordering},
	},
};

use parking_lot::Mutex;

/// Target app or window is leased by another process or session.
pub const APP_BUSY: &str = "COMPUTER_APP_BUSY";
/// Real pointer/keyboard is leased by another process or session.
pub const DRIVE_BUSY: &str = "COMPUTER_DRIVE_BUSY";
/// Lock root or file locking is unusable, or the request is malformed.
pub const LEASE_UNAVAILABLE: &str = "COMPUTER_LEASE_UNAVAILABLE";

const DRIVE_KEY: &str = "drive";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Mode {
	Shared,
	Exclusive,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum LockErr {
	Busy,
	Unavailable,
}

struct Holder {
	claim: String,
	owner: String,
	mode:  Mode,
}

struct Held {
	lock:    sys::LockFile,
	mode:    Mode,
	/// A failed lock conversion dropped the kernel lock; claims on it are void.
	lost:    bool,
	holders: Vec<Holder>,
}

impl Held {
	fn intact(&self) -> bool {
		!self.lost && self.lock.path_matches()
	}

	fn upgrade(&mut self) -> Result<(), LockErr> {
		match self.lock.set(Mode::Exclusive) {
			Ok(()) => {
				self.mode = Mode::Exclusive;
				Ok(())
			},
			Err(err) => {
				// flock conversion is not atomic: a failed upgrade may have dropped
				// the shared lock, so re-take it or void the key.
				if self.lock.set(Mode::Shared).is_err() {
					self.lost = true;
				}
				Err(err)
			},
		}
	}

	fn downgrade(&mut self) {
		if self.lock.set(Mode::Shared).is_ok() {
			self.mode = Mode::Shared;
		} else {
			self.lost = true;
		}
	}

	fn close(self) {
		let exclusive =
			!self.lost && (self.mode == Mode::Exclusive || self.lock.set(Mode::Exclusive).is_ok());
		self.lock.close(exclusive);
	}
}

struct Claim {
	owner:    String,
	app:      String,
	pid:      i32,
	window:   Option<u32>,
	drive:    bool,
	explicit: bool,
	keys:     Vec<String>,
}

#[derive(Default)]
struct State {
	keys:   HashMap<String, Held>,
	claims: HashMap<String, Claim>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Mutex::default);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn app_key(app: &str) -> String {
	format!("app-{:016x}", xxhash_rust::xxh64::xxh64(app.as_bytes(), 0))
}

fn wanted_keys(app: &str, pid: i32, window: Option<u32>, drive: bool) -> Vec<(String, Mode)> {
	if drive {
		vec![(DRIVE_KEY.to_owned(), Mode::Exclusive)]
	} else if let Some(window) = window {
		vec![(app_key(app), Mode::Shared), (format!("win-{pid}-{window}"), Mode::Exclusive)]
	} else {
		vec![(app_key(app), Mode::Exclusive)]
	}
}

enum Taken {
	New(String),
	Upgraded(String),
}

fn rollback(state: &mut State, taken: Vec<Taken>) {
	for step in taken.into_iter().rev() {
		match step {
			Taken::New(key) => {
				if let Some(held) = state.keys.remove(&key) {
					held.close();
				}
			},
			Taken::Upgraded(key) => {
				if let Some(held) = state.keys.get_mut(&key) {
					held.downgrade();
				}
			},
		}
	}
}

fn drop_claim(state: &mut State, id: &str, keys: &[String]) {
	for key in keys {
		let Some(held) = state.keys.get_mut(key) else {
			continue;
		};
		held.holders.retain(|holder| holder.claim != id);
		if held.holders.is_empty() {
			if let Some(held) = state.keys.remove(key) {
				held.close();
			}
		} else if held.mode == Mode::Exclusive
			&& held
				.holders
				.iter()
				.all(|holder| holder.mode == Mode::Shared)
		{
			held.downgrade();
		}
	}
}

/// Takes a lease for `owner` (a session id) without waiting.
///
/// `drive == true` takes only the process-wide `drive` lock; otherwise
/// `window: None` leases the whole app and `Some(id)` leases one window
/// (`pid` + `CGWindowID`) of it. Keys this owner already holds are shared, not
/// re-locked, yet the returned claim id is released on its own.
///
/// # Errors
/// [`APP_BUSY`] / [`DRIVE_BUSY`] when another process or session holds a
/// conflicting lease, [`LEASE_UNAVAILABLE`] when the lock root or `flock` is
/// unusable or the request is malformed (empty owner/app, window without pid).
pub fn acquire(
	owner: &str,
	app: &str,
	pid: i32,
	window: Option<u32>,
	drive: bool,
	explicit: bool,
) -> Result<String, &'static str> {
	if owner.is_empty() || (!drive && (app.is_empty() || (window.is_some() && pid <= 0))) {
		return Err(LEASE_UNAVAILABLE);
	}
	let busy = if drive { DRIVE_BUSY } else { APP_BUSY };
	let wanted = wanted_keys(app, pid, window, drive);
	let mut state = STATE.lock();

	// In-process checks first, so a busy result touches no file.
	for (key, mode) in &wanted {
		let Some(held) = state.keys.get(key) else {
			continue;
		};
		if held.holders.iter().any(|holder| {
			holder.owner != owner && (*mode == Mode::Exclusive || holder.mode == Mode::Exclusive)
		}) {
			return Err(busy);
		}
		if !held.intact() {
			return Err(LEASE_UNAVAILABLE);
		}
	}

	let mut taken = Vec::new();
	for (key, mode) in &wanted {
		let step = match state.keys.get_mut(key) {
			Some(held) if *mode == Mode::Exclusive && held.mode == Mode::Shared => {
				held.upgrade().map(|()| Taken::Upgraded(key.clone()))
			},
			Some(_) => continue,
			None => sys::lock_root()
				.and_then(|root| sys::LockFile::open(&root, key, *mode))
				.map(|lock| {
					state.keys.insert(key.clone(), Held {
						lock,
						mode: *mode,
						lost: false,
						holders: Vec::new(),
					});
					Taken::New(key.clone())
				}),
		};
		match step {
			Ok(step) => taken.push(step),
			Err(err) => {
				rollback(&mut state, taken);
				return Err(if err == LockErr::Busy {
					busy
				} else {
					LEASE_UNAVAILABLE
				});
			},
		}
	}

	let id = format!("lease-{}-{}", std::process::id(), NEXT_ID.fetch_add(1, Ordering::Relaxed));
	for (key, mode) in &wanted {
		if let Some(held) = state.keys.get_mut(key) {
			held
				.holders
				.push(Holder { claim: id.clone(), owner: owner.to_owned(), mode: *mode });
		}
	}
	state.claims.insert(id.clone(), Claim {
		owner: owner.to_owned(),
		app: app.to_owned(),
		pid,
		window,
		drive,
		explicit,
		keys: wanted.into_iter().map(|(key, _)| key).collect(),
	});
	Ok(id)
}

/// Releases one claim of `owner`. Returns `false` for unknown or foreign ids.
#[must_use]
pub fn release(owner: &str, id: &str) -> bool {
	let mut state = STATE.lock();
	if state
		.claims
		.get(id)
		.is_none_or(|claim| claim.owner != owner)
	{
		return false;
	}
	if let Some(claim) = state.claims.remove(id) {
		drop_claim(&mut state, id, &claim.keys);
	}
	true
}

/// Releases every automatic claim of `owner` (all owners when `None`), plus
/// explicit claims when `include_explicit`.
pub fn clear(owner: Option<&str>, include_explicit: bool) {
	let mut state = STATE.lock();
	let ids: Vec<String> = state
		.claims
		.iter()
		.filter(|(_, claim)| {
			owner.is_none_or(|owner| claim.owner == owner) && (include_explicit || !claim.explicit)
		})
		.map(|(id, _)| id.clone())
		.collect();
	for id in ids {
		if let Some(claim) = state.claims.remove(&id) {
			drop_claim(&mut state, &id, &claim.keys);
		}
	}
}

/// Snapshot of live in-process leases for fact-derived overlay indicators (⑩).
#[cfg(target_os = "macos")]
#[must_use]
pub fn indicator_sources() -> Vec<crate::computer::indicator::LeaseIndicatorSource> {
	use crate::computer::indicator::LeaseIndicatorSource;

	let state = STATE.lock();
	let mut out = Vec::new();
	for claim in state.claims.values() {
		if !live(&state, claim) {
			continue;
		}
		let src = if claim.drive {
			LeaseIndicatorSource::Drive
		} else if let Some(window_id) = claim.window {
			LeaseIndicatorSource::Window { pid: claim.pid, window_id }
		} else if claim.pid > 0 {
			LeaseIndicatorSource::App { pid: claim.pid }
		} else {
			continue;
		};
		if !out.contains(&src) {
			out.push(src);
		}
	}
	out
}

/// Whether claim `id` of `owner` still covers the target.
///
/// A drive claim covers `drive`, an app claim covers the app and any of its
/// windows, a window claim covers only that `pid` + window. Fails closed when
/// a backing lock was lost or its file no longer names the locked inode.
#[must_use]
pub fn validate(
	owner: &str,
	id: &str,
	app: &str,
	pid: i32,
	window: Option<u32>,
	drive: bool,
) -> bool {
	let need = if drive {
		Need::Drive
	} else {
		Need::Target { app: app.to_owned(), pid, window }
	};
	validate_all(owner, &[id.to_owned()], &[need])
}

/// One lock a native commit or pre-prompt reservation requires.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Need {
	/// The process-wide real pointer/keyboard lock.
	Drive,
	/// The app (`window: None`) or one window of it.
	Target { app: String, pid: i32, window: Option<u32> },
}

fn covers(claim: &Claim, need: &Need) -> bool {
	match need {
		Need::Drive => claim.drive,
		Need::Target { app, pid, window } => {
			!claim.drive
				&& claim.app == *app
				&& claim
					.window
					.is_none_or(|claimed| *window == Some(claimed) && claim.pid == *pid)
		},
	}
}

fn live(state: &State, claim: &Claim) -> bool {
	claim
		.keys
		.iter()
		.all(|key| state.keys.get(key).is_some_and(Held::intact))
}

/// Whether `ids` (confirm/lane leases) alone cover every need. Fails closed
/// when `ids` or `needs` is empty, or any id is empty, unknown, foreign, or
/// backed by a lost lock; never acquires.
#[must_use]
pub fn validate_all(owner: &str, ids: &[String], needs: &[Need]) -> bool {
	if owner.is_empty() || ids.is_empty() || needs.is_empty() {
		return false;
	}
	let state = STATE.lock();
	let mut claims = Vec::with_capacity(ids.len());
	for id in ids {
		match state.claims.get(id) {
			Some(claim) if claim.owner == owner && live(&state, claim) => claims.push(claim),
			_ => return false,
		}
	}
	needs
		.iter()
		.all(|need| claims.iter().any(|claim| covers(claim, need)))
}

/// Live claim of `owner` (explicit or automatic) already covering `need`.
fn covering(owner: &str, need: &Need) -> Option<String> {
	let state = STATE.lock();
	state
		.claims
		.iter()
		.filter(|(_, claim)| claim.owner == owner && covers(claim, need) && live(&state, claim))
		.map(|(id, _)| id.clone())
		.min()
}

/// Drops newly acquired claims unless [`Reservation::keep`] hands them to the
/// owner.
#[derive(Debug)]
pub struct Reservation {
	owner:    String,
	leases:   Vec<String>,
	acquired: Vec<String>,
	kept:     bool,
}

impl Reservation {
	/// Every lease covering the needs, reused ones included.
	#[must_use]
	pub const fn leases(&self) -> &[String] {
		self.leases.as_slice()
	}

	/// Keeps the claims; returns `(leases, newly acquired)`.
	#[must_use]
	pub fn keep(mut self) -> (Vec<String>, Vec<String>) {
		self.kept = true;
		(std::mem::take(&mut self.leases), std::mem::take(&mut self.acquired))
	}
}

impl Drop for Reservation {
	fn drop(&mut self) {
		if !self.kept {
			for id in self.acquired.drain(..) {
				let _ = release(&self.owner, &id);
			}
		}
	}
}

/// Reuses covering claims and acquires missing ones without waiting.
/// On failure, releases only what this call acquired.
///
/// # Errors
/// [`APP_BUSY`] / [`DRIVE_BUSY`] / [`LEASE_UNAVAILABLE`] as for [`acquire`];
/// [`LEASE_UNAVAILABLE`] for an empty owner or need list.
pub fn reserve(owner: &str, needs: &[Need]) -> Result<Reservation, &'static str> {
	if owner.is_empty() || needs.is_empty() {
		return Err(LEASE_UNAVAILABLE);
	}
	let mut reservation = Reservation {
		owner:    owner.to_owned(),
		leases:   Vec::new(),
		acquired: Vec::new(),
		kept:     false,
	};
	for need in needs {
		let id = if let Some(id) = covering(owner, need) {
			id
		} else {
			let id = match need {
				Need::Drive => acquire(owner, "", 0, None, true, false),
				Need::Target { app, pid, window } => acquire(owner, app, *pid, *window, false, false),
			}?;
			reservation.acquired.push(id.clone());
			id
		};
		if !reservation.leases.contains(&id) {
			reservation.leases.push(id);
		}
	}
	Ok(reservation)
}

#[cfg(unix)]
mod sys {
	use std::{
		fs::{self, DirBuilder, File, OpenOptions},
		os::{
			fd::AsRawFd,
			unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
		},
		path::{Path, PathBuf},
	};

	use super::{LockErr, Mode};

	/// Bounded retries when a releaser unlinks the file between open and lock.
	const OPEN_ATTEMPTS: usize = 8;

	pub struct LockFile {
		file: File,
		path: PathBuf,
	}

	impl LockFile {
		pub fn open(root: &Path, key: &str, mode: Mode) -> Result<Self, LockErr> {
			let path = root.join(format!("{key}.lock"));
			for _ in 0..OPEN_ATTEMPTS {
				let file = OpenOptions::new()
					.read(true)
					.write(true)
					.create(true)
					.mode(0o600)
					.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
					.open(&path)
					.map_err(|_| LockErr::Unavailable)?;
				let lock = Self { file, path: path.clone() };
				lock.set(mode)?;
				if lock.path_matches() {
					return Ok(lock);
				}
			}
			Err(LockErr::Unavailable)
		}

		pub fn set(&self, mode: Mode) -> Result<(), LockErr> {
			let op = match mode {
				Mode::Shared => libc::LOCK_SH,
				Mode::Exclusive => libc::LOCK_EX,
			} | libc::LOCK_NB;
			loop {
				// SAFETY: the fd is owned by `self.file` and stays open for the call.
				if unsafe { libc::flock(self.file.as_raw_fd(), op) } == 0 {
					return Ok(());
				}
				match std::io::Error::last_os_error().raw_os_error() {
					Some(libc::EINTR) => {},
					Some(libc::EWOULDBLOCK) => return Err(LockErr::Busy),
					_ => return Err(LockErr::Unavailable),
				}
			}
		}

		pub fn path_matches(&self) -> bool {
			match (self.file.metadata(), fs::symlink_metadata(&self.path)) {
				(Ok(open), Ok(named)) => open.dev() == named.dev() && open.ino() == named.ino(),
				_ => false,
			}
		}

		/// Closes the fd (dropping the lock). Only an exclusive holder unlinks,
		/// and only while the path still names its inode.
		pub fn close(self, exclusive: bool) {
			if exclusive && self.path_matches() {
				let _ = fs::remove_file(&self.path);
			}
		}
	}

	pub fn lock_root() -> Result<PathBuf, LockErr> {
		let base = temp_base().ok_or(LockErr::Unavailable)?;
		// SAFETY: geteuid has no preconditions.
		let uid = unsafe { libc::geteuid() };
		ensure_private_dir(&base.join(format!("skc-computer-leases-{uid}")), uid)
	}

	pub fn ensure_private_dir(dir: &Path, uid: u32) -> Result<PathBuf, LockErr> {
		match DirBuilder::new().mode(0o700).create(dir) {
			Ok(()) => {},
			Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {},
			Err(_) => return Err(LockErr::Unavailable),
		}
		let meta = fs::symlink_metadata(dir).map_err(|_| LockErr::Unavailable)?;
		#[allow(clippy::verbose_bit_mask, reason = "permission bits, not alignment")]
		let private = meta.mode() & 0o077 == 0;
		if meta.file_type().is_dir() && meta.uid() == uid && private {
			Ok(dir.to_path_buf())
		} else {
			Err(LockErr::Unavailable)
		}
	}

	#[cfg(test)]
	#[allow(clippy::unnecessary_wraps, reason = "same signature as the non-test variants")]
	fn temp_base() -> Option<PathBuf> {
		Some(super::tests::test_base())
	}

	#[cfg(all(not(test), target_os = "macos"))]
	fn temp_base() -> Option<PathBuf> {
		darwin_user_temp_dir()
	}

	#[cfg(all(not(test), not(target_os = "macos")))]
	fn temp_base() -> Option<PathBuf> {
		Some(std::env::temp_dir())
	}

	/// Per-user temp dir from `confstr`, immune to `TMPDIR` overrides.
	#[cfg(target_os = "macos")]
	pub fn darwin_user_temp_dir() -> Option<PathBuf> {
		use std::os::unix::ffi::OsStringExt;

		let mut buf = vec![0u8; libc::PATH_MAX as usize];
		// SAFETY: `buf` is writable for `buf.len()` bytes; confstr writes at most
		// that many, NUL-terminated, and returns the needed size including NUL.
		let needed = unsafe {
			libc::confstr(libc::_CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr().cast(), buf.len())
		};
		if needed <= 1 || needed > buf.len() {
			return None;
		}
		buf.truncate(needed - 1);
		Some(PathBuf::from(std::ffi::OsString::from_vec(buf)))
	}
}

#[cfg(not(unix))]
mod sys {
	use std::path::{Path, PathBuf};

	use super::{LockErr, Mode};

	pub struct LockFile;

	impl LockFile {
		pub fn open(_root: &Path, _key: &str, _mode: Mode) -> Result<Self, LockErr> {
			Err(LockErr::Unavailable)
		}

		pub fn set(&self, _mode: Mode) -> Result<(), LockErr> {
			Err(LockErr::Unavailable)
		}

		pub fn path_matches(&self) -> bool {
			false
		}

		pub fn close(self, _exclusive: bool) {}
	}

	pub fn lock_root() -> Result<PathBuf, LockErr> {
		Err(LockErr::Unavailable)
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::{
		io::{BufRead, BufReader, Read, Write},
		os::unix::{fs::PermissionsExt, process::ExitStatusExt},
		path::PathBuf,
		process::{Child, Command, ExitStatus, Stdio},
		sync::{OnceLock, mpsc},
		thread,
		time::{Duration, Instant},
	};

	use super::*;

	const ROOT_ENV: &str = "SKC_LEASE_TEST_ROOT";
	const CHILD_APP_ENV: &str = "SKC_LEASE_CHILD_APP";
	const CHILD_MARKER: &str = "SKC_LEASE_CHILD=";
	/// Set for the SIGSTOP child: it also holds the drive lease.
	const CHILD_DRIVE_ENV: &str = "SKC_LEASE_CHILD_DRIVE";
	/// Bound on the child's `SKC_LEASE_CHILD=` handshake.
	const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
	/// Synthetic window owner pid of the SIGSTOP child (the cross child uses
	/// 4242).
	const SIGSTOP_CHILD_PID: i32 = 4243;

	/// Serializes in-process tests touching the process-wide `drive` key.
	static DRIVE_TESTS: Mutex<()> = Mutex::new(());

	/// Test lock base: unique per test process, inherited by spawned children.
	pub fn test_base() -> PathBuf {
		static BASE: OnceLock<PathBuf> = OnceLock::new();
		BASE
			.get_or_init(|| {
				let base = std::env::var_os(ROOT_ENV).map_or_else(
					|| std::env::temp_dir().join(format!("skc-lease-test-{}", std::process::id())),
					PathBuf::from,
				);
				std::fs::create_dir_all(&base).expect("create test lock base");
				base
			})
			.clone()
	}

	fn unique_app(name: &str) -> String {
		format!("com.skc.lease-test.{name}.{}", std::process::id())
	}

	fn lock_path(key: &str) -> PathBuf {
		sys::lock_root()
			.expect("lock root")
			.join(format!("{key}.lock"))
	}

	/// Owned child test process: killed (works while stopped) and reaped on
	/// drop, so a panicking test leaves no stray process.
	struct OwnedChild(Child);

	impl Drop for OwnedChild {
		fn drop(&mut self) {
			if matches!(self.0.try_wait(), Ok(None)) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}
	}

	impl OwnedChild {
		fn wait_exit(&mut self, timeout: Duration) -> ExitStatus {
			let deadline = Instant::now() + timeout;
			loop {
				if let Some(status) = self.0.try_wait().expect("try_wait child") {
					return status;
				}
				assert!(Instant::now() < deadline, "child did not exit within {timeout:?}");
				thread::sleep(Duration::from_millis(10));
			}
		}
	}

	/// Spawns `lease_cross_process_child` from this test binary on the same
	/// private lock base and waits at most [`HANDSHAKE_TIMEOUT`] for its state.
	fn spawn_lease_child(app: &str, drive: bool) -> (OwnedChild, String) {
		let mut cmd = Command::new(std::env::current_exe().expect("test exe"));
		cmd.args(["lease_cross_process_child", "--nocapture", "--test-threads=1"])
			.env(ROOT_ENV, test_base())
			.env(CHILD_APP_ENV, app)
			.env_remove(CHILD_DRIVE_ENV)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped());
		if drive {
			cmd.env(CHILD_DRIVE_ENV, "1");
		}
		let mut child = OwnedChild(cmd.spawn().expect("spawn child"));
		let stdout = child.0.stdout.take().expect("child stdout");
		let (tx, rx) = mpsc::channel();
		thread::spawn(move || {
			let mut tx = Some(tx);
			// Keep draining after the marker so the child never writes into a closed pipe.
			for line in BufReader::new(stdout).lines().map_while(Result::ok) {
				if let Some((_, state)) = line.split_once(CHILD_MARKER)
					&& let Some(tx) = tx.take()
				{
					let _ = tx.send(state.to_owned());
				}
			}
		});
		let state = rx
			.recv_timeout(HANDSHAKE_TIMEOUT)
			.expect("child handshake within timeout");
		(child, state)
	}

	/// Waits (bounded) until our own child reports stopped, without reaping it.
	fn wait_stopped(pid: libc::pid_t) {
		let deadline = Instant::now() + Duration::from_secs(5);
		loop {
			let mut status = 0;
			// SAFETY: `pid` is our own unreaped child; WNOHANG | WUNTRACED only
			// reports a stop and never blocks.
			let got = unsafe { libc::waitpid(pid, &raw mut status, libc::WNOHANG | libc::WUNTRACED) };
			if got == pid {
				assert!(libc::WIFSTOPPED(status), "child exited instead of stopping");
				return;
			}
			assert_eq!(got, 0, "waitpid on own child failed");
			assert!(Instant::now() < deadline, "child did not stop");
			thread::sleep(Duration::from_millis(10));
		}
	}

	#[test]
	fn app_claim_excludes_other_owner_but_covers_own_windows() {
		let app = unique_app("app-excl");
		let a = acquire("a", &app, 10, None, false, true).expect("a app");
		assert_eq!(acquire("b", &app, 10, None, false, false), Err(APP_BUSY));
		assert_eq!(acquire("b", &app, 10, Some(1), false, false), Err(APP_BUSY));
		let a_win = acquire("a", &app, 10, Some(1), false, false).expect("a window under own app");

		assert!(release("a", &a));
		// A's window claim keeps app shared: B may take another window, not this one or
		// the app.
		let b_win = acquire("b", &app, 10, Some(2), false, false).expect("b other window");
		assert_eq!(acquire("b", &app, 10, Some(1), false, false), Err(APP_BUSY));
		assert_eq!(acquire("b", &app, 10, None, false, false), Err(APP_BUSY));
		assert!(validate("a", &a_win, &app, 10, Some(1), false));

		assert!(release("a", &a_win));
		assert!(release("b", &b_win));
		assert!(!lock_path(&app_key(&app)).exists(), "released app lock file is unlinked");
		assert!(!lock_path("win-10-1").exists(), "released window lock file is unlinked");
	}

	#[test]
	fn overlapping_tokens_release_independently() {
		let app = unique_app("tokens");
		let explicit = acquire("a", &app, 11, None, false, true).expect("explicit");
		let auto = acquire("a", &app, 11, None, false, false).expect("auto");
		let auto_win = acquire("a", &app, 11, Some(5), false, false).expect("auto window");
		assert_ne!(explicit, auto);
		assert!(!explicit.is_empty() && !auto.is_empty());

		assert!(!release("b", &auto), "foreign owner cannot release");
		assert!(release("a", &auto));
		assert!(!release("a", &auto), "double release is rejected");
		assert!(validate("a", &explicit, &app, 11, None, false));
		assert!(validate("a", &auto_win, &app, 11, Some(5), false));
		assert_eq!(acquire("b", &app, 11, None, false, false), Err(APP_BUSY));

		assert!(release("a", &explicit));
		// Remaining window claim downgraded the app lock to shared.
		let b_win = acquire("b", &app, 11, Some(6), false, false).expect("b other window");
		assert!(release("a", &auto_win));
		assert!(release("b", &b_win));
	}

	#[test]
	fn own_window_claims_upgrade_to_app_claim() {
		let app = unique_app("upgrade");
		let a_win = acquire("a", &app, 12, Some(1), false, false).expect("a window");
		let b_win = acquire("b", &app, 12, Some(2), false, false).expect("b window");
		assert_eq!(acquire("a", &app, 12, None, false, true), Err(APP_BUSY));
		assert!(release("b", &b_win));
		let a_app = acquire("a", &app, 12, None, false, true).expect("upgrade after b left");
		assert!(validate("a", &a_win, &app, 12, Some(1), false));
		assert_eq!(acquire("b", &app, 12, Some(2), false, false), Err(APP_BUSY));
		assert!(release("a", &a_app));
		assert!(release("a", &a_win));
	}

	#[test]
	fn drive_claim_locks_only_drive() {
		let _drive = DRIVE_TESTS.lock();
		let app = unique_app("drive");
		let drive = acquire("a", &app, 13, None, true, false).expect("drive");
		let b_app = acquire("b", &app, 13, None, false, false).expect("app is not leased by drive");
		assert_eq!(acquire("b", &app, 13, None, true, false), Err(DRIVE_BUSY));
		assert!(validate("a", &drive, "other.app", 1, None, true));
		assert!(!validate("a", &drive, &app, 13, None, false));
		assert!(release("a", &drive));
		let b_drive = acquire("b", &app, 13, None, true, false).expect("drive after release");
		assert!(release("b", &b_drive));
		assert!(release("b", &b_app));
	}

	#[test]
	fn clear_respects_owner_and_explicit() {
		let app = unique_app("clear");
		let explicit = acquire("c1", &app, 14, Some(1), false, true).expect("explicit");
		let auto = acquire("c1", &app, 14, Some(2), false, false).expect("auto");
		let other = acquire("c2", &app, 14, Some(3), false, false).expect("other owner");

		clear(Some("c1"), false);
		assert!(!validate("c1", &auto, &app, 14, Some(2), false));
		assert!(validate("c1", &explicit, &app, 14, Some(1), false));
		assert!(validate("c2", &other, &app, 14, Some(3), false));

		clear(Some("c1"), true);
		assert!(!validate("c1", &explicit, &app, 14, Some(1), false));
		assert!(validate("c2", &other, &app, 14, Some(3), false));
		assert!(release("c2", &other));
	}

	#[test]
	fn validate_rejects_mismatched_targets() {
		let app = unique_app("validate");
		let win = acquire("v", &app, 15, Some(9), false, false).expect("window");
		assert!(validate("v", &win, &app, 15, Some(9), false));
		assert!(!validate("w", &win, &app, 15, Some(9), false));
		assert!(!validate("v", &win, &app, 15, Some(8), false));
		assert!(!validate("v", &win, &app, 16, Some(9), false));
		assert!(!validate("v", &win, &app, 15, None, false));
		assert!(!validate("v", &win, "other.app", 15, Some(9), false));
		assert!(!validate("v", "lease-missing", &app, 15, Some(9), false));

		// A lock file swapped behind our back fails closed.
		let path = lock_path("win-15-9");
		std::fs::remove_file(&path).expect("unlink window lock");
		assert!(!validate("v", &win, &app, 15, Some(9), false));
		assert_eq!(acquire("v", &app, 15, Some(9), false, false), Err(LEASE_UNAVAILABLE));
		assert!(release("v", &win));
	}

	#[test]
	fn malformed_requests_are_unavailable() {
		assert_eq!(acquire("", "x", 1, None, false, false), Err(LEASE_UNAVAILABLE));
		assert_eq!(acquire("o", "", 1, None, false, false), Err(LEASE_UNAVAILABLE));
		assert_eq!(acquire("o", "x", 0, Some(1), false, false), Err(LEASE_UNAVAILABLE));
	}

	fn target(app: &str, pid: i32, window: Option<u32>) -> Need {
		Need::Target { app: app.to_owned(), pid, window }
	}

	#[test]
	fn reserve_reuses_covering_claims_and_keeps_new_ones_until_shutdown() {
		let app = unique_app("reserve-reuse");
		let explicit = acquire("r1", &app, 20, None, false, true).expect("explicit app");
		let reused = reserve("r1", &[
			target(&app, 20, Some(1)),
			target(&app, 20, None),
			target(&app, 20, Some(1)),
		])
		.expect("reserve under explicit app claim");
		assert_eq!(reused.keep(), (vec![explicit.clone()], Vec::new()));

		let other = unique_app("reserve-reuse-other");
		let needs =
			[target(&other, 21, Some(4)), target(&other, 21, Some(4)), target(&app, 20, Some(2))];
		let (leases, acquired) = reserve("r1", &needs).expect("reserve new window").keep();
		assert_eq!(acquired.len(), 1, "duplicate needs share one new claim");
		assert_eq!(leases.len(), 2);
		assert!(leases.contains(&explicit) && leases.contains(&acquired[0]));
		assert!(validate_all("r1", &leases, &needs));

		clear(Some("r1"), false);
		assert!(!validate("r1", &acquired[0], &other, 21, Some(4), false));
		assert!(validate("r1", &explicit, &app, 20, Some(1), false));
		assert!(release("r1", &explicit));
	}

	#[test]
	fn reserve_rolls_back_partial_acquisition() {
		let free = unique_app("reserve-free");
		let busy = unique_app("reserve-busy");
		let foreign = acquire("r2b", &busy, 22, None, false, true).expect("foreign app");
		let reused = acquire("r2", &free, 23, Some(9), false, true).expect("reused window");
		let needs = [target(&free, 23, Some(9)), target(&free, 23, Some(8)), target(&busy, 22, None)];
		assert_eq!(reserve("r2", &needs).err(), Some(APP_BUSY));

		assert!(validate("r2", &reused, &free, 23, Some(9), false), "reused claim untouched");
		let probe = acquire("r2c", &free, 23, Some(8), false, false).expect("rolled-back window");
		assert!(release("r2c", &probe));
		assert!(release("r2", &reused));
		let whole = acquire("r2c", &free, 23, None, false, false).expect("app free after rollback");
		assert!(release("r2c", &whole));
		assert!(release("r2b", &foreign));
	}

	#[test]
	fn dropped_reservation_releases_only_new_claims() {
		let app = unique_app("reserve-drop");
		let explicit = acquire("r3", &app, 24, Some(1), false, true).expect("explicit window");
		let needs = [target(&app, 24, Some(1)), target(&app, 24, Some(2))];
		let reservation = reserve("r3", &needs).expect("reserve");
		let leases = reservation.leases().to_vec();
		assert_eq!(leases.len(), 2);
		assert!(leases.contains(&explicit));
		assert!(validate_all("r3", &leases, &needs));

		// A failed commit drops the reservation without `keep`.
		drop(reservation);
		assert!(validate("r3", &explicit, &app, 24, Some(1), false));
		assert!(!validate_all("r3", &leases, &needs));
		let probe = acquire("r3b", &app, 24, Some(2), false, false).expect("new window released");
		assert!(release("r3b", &probe));
		assert!(release("r3", &explicit));
	}

	#[test]
	fn validate_all_rejects_missing_empty_and_foreign_ids() {
		let app = unique_app("confirm");
		let need = [target(&app, 25, None)];
		let id = acquire("r4", &app, 25, None, false, true).expect("explicit app");
		assert!(validate_all("r4", std::slice::from_ref(&id), &need));
		assert!(!validate_all("r4", &[], &need));
		assert!(!validate_all("r4", &[String::new()], &need));
		assert!(!validate_all("r4", &[id.clone(), String::new()], &need));
		assert!(!validate_all("r4", &[id.clone(), "lease-missing".to_owned()], &need));
		assert!(!validate_all("r4b", std::slice::from_ref(&id), &need));
		assert!(!validate_all("", std::slice::from_ref(&id), &need));
		assert!(!validate_all("r4", std::slice::from_ref(&id), &[]));
		assert!(!validate_all("r4", std::slice::from_ref(&id), &[Need::Drive]));
		assert_eq!(reserve("r4", &[]).err(), Some(LEASE_UNAVAILABLE));
		assert_eq!(reserve("", &need).err(), Some(LEASE_UNAVAILABLE));
		assert!(release("r4", &id));
	}

	#[test]
	fn lock_root_must_be_private_dir() {
		// SAFETY: geteuid has no preconditions.
		let uid = unsafe { libc::geteuid() };
		let base = test_base();
		let root = sys::lock_root().expect("root");
		let mode = std::fs::metadata(&root).expect("meta").permissions().mode();
		assert_eq!(mode & 0o777, 0o700);

		let loose = base.join("loose");
		std::fs::create_dir_all(&loose).expect("loose dir");
		std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o755)).expect("chmod");
		assert_eq!(sys::ensure_private_dir(&loose, uid), Err(LockErr::Unavailable));

		let link = base.join("link");
		let _ = std::fs::remove_file(&link);
		std::os::unix::fs::symlink(&root, &link).expect("symlink");
		assert_eq!(sys::ensure_private_dir(&link, uid), Err(LockErr::Unavailable));
		assert_eq!(sys::ensure_private_dir(&root, uid.wrapping_add(1)), Err(LockErr::Unavailable));
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn darwin_user_temp_dir_is_a_directory() {
		let dir = sys::darwin_user_temp_dir().expect("confstr temp dir");
		assert!(dir.is_dir());
	}

	/// Child side of `cross_process_lease_conflicts` and
	/// `stopped_then_killed_child_leases_recover`; a no-op in normal runs.
	#[test]
	fn lease_cross_process_child() {
		let Ok(app) = std::env::var(CHILD_APP_ENV) else {
			return;
		};
		let drive = std::env::var_os(CHILD_DRIVE_ENV).is_some();
		let pid = if drive { SIGSTOP_CHILD_PID } else { 4242 };
		let held = acquire("child", &app, pid, Some(7), false, true).and_then(|_| {
			if drive {
				acquire("child", &app, pid, None, true, true)
			} else {
				Ok(String::new())
			}
		});
		let state = match held {
			Ok(_) => "held",
			Err(code) => code,
		};
		println!("{CHILD_MARKER}{state}");
		std::io::stdout().flush().expect("flush");
		// Hold the leases until the parent closes stdin, then exit without releasing.
		let _ = std::io::stdin().read_to_end(&mut Vec::new());
	}

	#[test]
	fn cross_process_lease_conflicts() {
		let app = unique_app("cross");
		let (mut child, state) = spawn_lease_child(&app, false);
		assert_eq!(state, "held");

		assert_eq!(acquire("parent", &app, 4242, Some(7), false, false), Err(APP_BUSY));
		assert_eq!(acquire("parent", &app, 4242, None, false, false), Err(APP_BUSY));
		let other_win = acquire("parent", &app, 4242, Some(8), false, false).expect("other window");
		assert_eq!(acquire("parent", &app, 4242, None, false, true), Err(APP_BUSY));
		assert!(validate("parent", &other_win, &app, 4242, Some(8), false));

		drop(child.0.stdin.take());
		assert!(child.wait_exit(HANDSHAKE_TIMEOUT).success());

		// The kernel dropped the child's locks on exit; the same-owner upgrade now
		// succeeds.
		let app_claim =
			acquire("parent", &app, 4242, None, false, true).expect("app after child exit");
		let same_win =
			acquire("parent", &app, 4242, Some(7), false, false).expect("window after exit");
		assert!(release("parent", &same_win));
		assert!(release("parent", &app_claim));
		assert!(release("parent", &other_win));
	}

	/// A SIGSTOPped holder keeps its window and drive leases (no TTL eviction);
	/// only SIGKILL + reap of that owned child frees them. Slow (30 s stop), so
	/// ignored by default; run with `--ignored`.
	#[test]
	#[ignore = "slow: holds a SIGSTOPped child test process for 30 s"]
	fn stopped_then_killed_child_leases_recover() {
		const STOP_HOLD: Duration = Duration::from_secs(30);
		const RECOVERY_LIMIT: Duration = Duration::from_secs(2);
		let pid = SIGSTOP_CHILD_PID;

		let _drive = DRIVE_TESTS.lock();
		let app = unique_app("sigstop");
		let (mut child, state) = spawn_lease_child(&app, true);
		assert_eq!(state, "held");
		let child_pid = libc::pid_t::try_from(child.0.id()).expect("child pid");
		assert!(child_pid > 0);

		// SAFETY: `child_pid` is our own unreaped child, so it names no other process.
		assert_eq!(unsafe { libc::kill(child_pid, libc::SIGSTOP) }, 0, "SIGSTOP own child");
		wait_stopped(child_pid);

		let assert_busy = |phase: &str| {
			assert_eq!(
				acquire("parent", &app, pid, Some(7), false, false),
				Err(APP_BUSY),
				"{phase}: window"
			);
			assert_eq!(
				acquire("parent", &app, pid, None, false, false),
				Err(APP_BUSY),
				"{phase}: app"
			);
			assert_eq!(
				acquire("parent", &app, pid, None, true, false),
				Err(DRIVE_BUSY),
				"{phase}: drive"
			);
			let other = acquire("parent", &app, pid, Some(8), false, false)
				.unwrap_or_else(|code| panic!("{phase}: other window: {code}"));
			assert!(release("parent", &other));
		};
		assert_busy("stopped");
		thread::sleep(STOP_HOLD);
		assert!(child.0.try_wait().expect("try_wait child").is_none(), "stopped child stays alive");
		assert_busy("after 30 s stop");

		child.0.kill().expect("SIGKILL own child");
		let status = child.wait_exit(Duration::from_secs(5));
		assert_eq!(status.signal(), Some(libc::SIGKILL));
		let reaped = Instant::now();

		let (window, drive) = loop {
			let window = acquire("parent", &app, pid, Some(7), false, false);
			let drive = acquire("parent", &app, pid, None, true, false);
			if let (Ok(window), Ok(drive)) = (&window, &drive) {
				break (window.clone(), drive.clone());
			}
			let pending = format!("window {window:?}, drive {drive:?}");
			for id in [window, drive].into_iter().flatten() {
				assert!(release("parent", &id));
			}
			assert!(reaped.elapsed() < RECOVERY_LIMIT, "leases not recovered within 2 s: {pending}");
			thread::sleep(Duration::from_millis(20));
		};
		let app_claim =
			acquire("parent", &app, pid, None, false, true).expect("app after child reaped");
		assert!(reaped.elapsed() < RECOVERY_LIMIT, "recovery exceeded 2 s");
		assert!(release("parent", &app_claim));
		assert!(release("parent", &window));
		assert!(release("parent", &drive));
	}
}
