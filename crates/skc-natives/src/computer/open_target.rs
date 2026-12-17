//! Safe resolution and execution for `computer` `open` targets (apps, plain
//! folders, `http`/`https` links, and `mailto:` drafts).
//!
//! Resolution is pure and fail-closed:
//! - Only `http`, `https`, and `mailto` URI schemes are permitted; refused
//!   schemes never fall through to application lookup.
//! - Paths resolve only to existing plain directories (never files, `.app`
//!   bundles, or arbitrary executables).
//! - Application names resolve case-insensitively inside standard macOS
//!   application directories (`/Applications`, `/System/Applications`,
//!   `~/Applications` and their `Utilities` subdirectories), never via shell
//!   expansion.

use std::{
	fmt,
	path::{Path, PathBuf},
};

/// Resolved open target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenTarget {
	/// An `http://`, `https://`, or `mailto:` URL.
	Link(String),
	/// An existing plain directory (never a package or file).
	Folder(PathBuf),
	/// A macOS `.app` bundle inside standard Applications directories.
	App(PathBuf),
}

impl OpenTarget {
	#[must_use]
	pub const fn kind(&self) -> &'static str {
		match self {
			Self::Link(_) => "link",
			Self::Folder(_) => "folder",
			Self::App(_) => "app",
		}
	}

	#[must_use]
	pub fn display_value(&self) -> String {
		match self {
			Self::Link(url) => url.clone(),
			Self::Folder(path) | Self::App(path) => path.display().to_string(),
		}
	}
}

/// Validation or resolution failure for an `open` target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
	/// Disallowed URI scheme (e.g. `file://`, `javascript:`, `ssh://`).
	SchemeRefused(String),
	/// Malformed URL, embedded credentials, control characters, or unsupported
	/// `mailto:` query parameter.
	InvalidUrl(String),
	/// Target did not resolve to an allowed app, plain folder, or URL.
	NotFound(String),
	/// Native OS launch failed.
	LaunchFailed(String),
}

impl OpenError {
	#[must_use]
	pub const fn code(&self) -> &'static str {
		match self {
			Self::SchemeRefused(_) | Self::InvalidUrl(_) => "COMPUTER_SAFETY_DENIED",
			Self::NotFound(_) => "COMPUTER_OPEN_NOT_FOUND",
			Self::LaunchFailed(_) => "COMPUTER_ERROR",
		}
	}
}

impl fmt::Display for OpenError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::SchemeRefused(scheme) => {
				write!(f, "URI scheme '{scheme}:' is refused; only http, https, and mailto are allowed")
			},
			Self::InvalidUrl(reason) => write!(f, "invalid URL target: {reason}"),
			Self::NotFound(target) => {
				write!(
					f,
					"target '{target}' did not match an installed app, plain folder, or allowed URL"
				)
			},
			Self::LaunchFailed(reason) => write!(f, "failed to open target: {reason}"),
		}
	}
}

impl std::error::Error for OpenError {}

const MAX_URL_LEN: usize = 200;

/// Standard macOS application search directories.
#[must_use]
pub fn app_directories(home: &Path) -> Vec<PathBuf> {
	vec![
		PathBuf::from("/Applications"),
		PathBuf::from("/Applications/Utilities"),
		PathBuf::from("/System/Applications"),
		PathBuf::from("/System/Applications/Utilities"),
		home.join("Applications"),
	]
}

fn well_known_folder(lower: &str, home: &Path) -> Option<PathBuf> {
	match lower {
		"home" | "home folder" => Some(home.to_path_buf()),
		"desktop" => Some(home.join("Desktop")),
		"documents" => Some(home.join("Documents")),
		"downloads" => Some(home.join("Downloads")),
		"pictures" => Some(home.join("Pictures")),
		"music" => Some(home.join("Music")),
		"movies" => Some(home.join("Movies")),
		"public" => Some(home.join("Public")),
		"applications" => Some(PathBuf::from("/Applications")),
		_ => None,
	}
}

/// Detect whether `text` begins with a URI scheme (`scheme:...`).
fn extract_uri_scheme(text: &str) -> Option<&str> {
	let colon = text.find(':')?;
	let scheme = &text[..colon];
	let mut chars = scheme.chars();
	let first = chars.next()?;
	if !first.is_ascii_alphabetic() {
		return None;
	}
	if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) {
		return None;
	}
	Some(scheme)
}

fn contains_encoded_control_char(text: &str) -> bool {
	let bytes = text.as_bytes();
	let mut i = 0;
	while i < bytes.len() {
		if bytes[i] == b'%' && i + 2 < bytes.len() {
			if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
				let decoded = (hi << 4) | lo;
				if decoded < 0x20 || decoded == 0x7f {
					return true;
				}
			}
			i += 3;
		} else {
			i += 1;
		}
	}
	false
}

const fn hex_val(byte: u8) -> Option<u8> {
	match byte {
		b'0'..=b'9' => Some(byte - b'0'),
		b'a'..=b'f' => Some(byte - b'a' + 10),
		b'A'..=b'F' => Some(byte - b'A' + 10),
		_ => None,
	}
}

/// Validate a URI target. Returns `Ok(None)` when `raw` does not carry a URI
/// scheme; returns `Err` for any refused or malformed URI so refused schemes
/// never fall through to app/folder lookup.
///
/// # Errors
/// Returns [`OpenError::SchemeRefused`] or [`OpenError::InvalidUrl`].
pub fn validate_link(raw: &str) -> Result<Option<String>, OpenError> {
	let text = raw.trim();
	let Some(scheme_raw) = extract_uri_scheme(text) else {
		return Ok(None);
	};
	let scheme = scheme_raw.to_ascii_lowercase();
	if !matches!(scheme.as_str(), "http" | "https" | "mailto") {
		return Err(OpenError::SchemeRefused(scheme));
	}
	if text.len() > MAX_URL_LEN {
		return Err(OpenError::InvalidUrl(format!("URL exceeds {MAX_URL_LEN} characters")));
	}
	if text.contains('\\')
		|| text.chars().any(|c| c.is_control() || c.is_whitespace())
		|| contains_encoded_control_char(text)
	{
		return Err(OpenError::InvalidUrl(
			"URL contains backslashes, whitespace, or control characters".into(),
		));
	}

	let rest = &text[scheme_raw.len() + 1..];
	if scheme == "mailto" {
		if rest.starts_with("//") || rest.contains('#') {
			return Err(OpenError::InvalidUrl("mailto must not include a host or fragment".into()));
		}
		let (addr, query) = match rest.split_once('?') {
			Some((a, q)) => (a, Some(q)),
			None => (rest, None),
		};
		let (local, domain) = addr
			.split_once('@')
			.ok_or_else(|| OpenError::InvalidUrl("mailto requires user@domain".into()))?;
		if local.is_empty()
			|| domain.is_empty()
			|| !domain.contains('.')
			|| local
				.chars()
				.any(|c| matches!(c, '@' | '/' | ':' | ',' | ';' | '?' | '&' | '%'))
			|| !domain
				.chars()
				.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
		{
			return Err(OpenError::InvalidUrl("invalid mailto recipient address".into()));
		}
		if let Some(q) = query {
			for pair in q.split('&') {
				let (k, _) = pair.split_once('=').ok_or_else(|| {
					OpenError::InvalidUrl("mailto query parameters must be key=value".into())
				})?;
				let key = k.to_ascii_lowercase();
				if !matches!(key.as_str(), "subject" | "body") {
					return Err(OpenError::InvalidUrl(format!(
						"unsupported mailto parameter '{key}'; only subject and body are allowed"
					)));
				}
			}
		}
		return Ok(Some(text.to_string()));
	}

	// http / https
	let after_slashes = rest
		.strip_prefix("//")
		.ok_or_else(|| OpenError::InvalidUrl("http(s) URL must start with //".into()))?;
	let authority_end = after_slashes
		.find(['/', '?', '#'])
		.unwrap_or(after_slashes.len());
	let authority = &after_slashes[..authority_end];
	if authority.is_empty() || authority.contains('@') || authority.contains('%') {
		return Err(OpenError::InvalidUrl(
			"http(s) authority must be non-empty and must not contain credentials or percent-encoding"
				.into(),
		));
	}
	let (host, port) = if authority.starts_with('[') {
		let close = authority
			.find(']')
			.ok_or_else(|| OpenError::InvalidUrl("unclosed IPv6 host literal".into()))?;
		let host = &authority[..=close];
		let rem = &authority[close + 1..];
		let port = if rem.is_empty() {
			None
		} else if let Some(p) = rem.strip_prefix(':') {
			Some(p)
		} else {
			return Err(OpenError::InvalidUrl("unexpected characters after IPv6 host".into()));
		};
		(host, port)
	} else {
		match authority.rsplit_once(':') {
			Some((h, p)) => (h, Some(p)),
			None => (authority, None),
		}
	};
	if host.is_empty() {
		return Err(OpenError::InvalidUrl("http(s) host is empty".into()));
	}
	if let Some(port_str) = port {
		let parsed: u16 = port_str
			.parse()
			.map_err(|_| OpenError::InvalidUrl("invalid port number".into()))?;
		if parsed == 0 {
			return Err(OpenError::InvalidUrl("port 0 is invalid".into()));
		}
	}

	Ok(Some(text.to_string()))
}

fn is_plain_folder_fs(path: &Path) -> bool {
	if path
		.extension()
		.and_then(|e| e.to_str())
		.is_some_and(|e| e.eq_ignore_ascii_case("app"))
	{
		return false;
	}
	std::fs::metadata(path).is_ok_and(|meta| meta.is_dir())
}

fn list_dir_fs(dir: &Path) -> Vec<String> {
	let Ok(entries) = std::fs::read_dir(dir) else {
		return Vec::new();
	};
	entries
		.flatten()
		.filter_map(|entry| entry.file_name().into_string().ok())
		.collect()
}

/// Resolve an `open` target using injected filesystem probes (for pure tests).
///
/// # Errors
/// Returns [`OpenError`] if a scheme is refused, a URL is malformed, or no
/// allowed folder/application matches.
pub fn resolve_target_with<F, L>(
	raw: &str,
	home: &Path,
	is_plain_folder: F,
	list_dir: L,
) -> Result<OpenTarget, OpenError>
where
	F: Fn(&Path) -> bool,
	L: Fn(&Path) -> Vec<String>,
{
	let trimmed = raw.trim();
	if trimmed.is_empty() || trimmed.contains('\0') {
		return Err(OpenError::NotFound(trimmed.to_string()));
	}

	if let Some(url) = validate_link(trimmed)? {
		return Ok(OpenTarget::Link(url));
	}

	if trimmed.starts_with('/') || trimmed == "~" || trimmed.starts_with("~/") {
		let expanded = if trimmed == "~" {
			home.to_path_buf()
		} else if let Some(rest) = trimmed.strip_prefix("~/") {
			home.join(rest)
		} else {
			PathBuf::from(trimmed)
		};
		if is_plain_folder(&expanded) {
			return Ok(OpenTarget::Folder(expanded));
		}
		return Err(OpenError::NotFound(trimmed.to_string()));
	}

	let lower = trimmed.to_ascii_lowercase();
	if let Some(folder_path) = well_known_folder(&lower, home)
		&& is_plain_folder(&folder_path)
	{
		return Ok(OpenTarget::Folder(folder_path));
	}

	if trimmed.contains('/') || trimmed.contains("..") {
		return Err(OpenError::NotFound(trimmed.to_string()));
	}

	let want = if Path::new(&lower)
		.extension()
		.is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
	{
		lower
	} else {
		format!("{lower}.app")
	};
	for dir in app_directories(home) {
		for entry in list_dir(&dir) {
			if entry.to_ascii_lowercase() == want {
				return Ok(OpenTarget::App(dir.join(entry)));
			}
		}
	}

	Err(OpenError::NotFound(trimmed.to_string()))
}

/// Resolve an `open` target against the host filesystem.
///
/// # Errors
/// Returns [`OpenError`] on invalid/refused/unresolvable target.
pub fn resolve_target(raw: &str) -> Result<OpenTarget, OpenError> {
	let home = std::env::var_os("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from);
	resolve_target_with(raw, &home, is_plain_folder_fs, list_dir_fs)
}

/// Execute an `open` action on macOS using `/usr/bin/open` (no shell).
///
/// When `dry_run` is true, validates and resolves `target` without launching
/// anything. When `background` is true, passes `-g` so macOS opens the target
/// without taking focus away from the user's current window.
///
/// # Errors
/// Returns [`OpenError`] if validation fails or `/usr/bin/open` exits non-zero.
#[cfg(target_os = "macos")]
pub fn execute_open(raw: &str, background: bool, dry_run: bool) -> Result<OpenTarget, OpenError> {
	let resolved = resolve_target(raw)?;
	if dry_run {
		return Ok(resolved);
	}

	let mut cmd = std::process::Command::new("/usr/bin/open");
	if background {
		cmd.arg("-g");
	}
	match &resolved {
		OpenTarget::App(path) => {
			cmd.arg("-a").arg(path);
		},
		OpenTarget::Folder(path) => {
			cmd.arg(path);
		},
		OpenTarget::Link(url) => {
			cmd.arg(url);
		},
	}

	let output = cmd
		.output()
		.map_err(|err| OpenError::LaunchFailed(format!("failed to spawn /usr/bin/open: {err}")))?;
	if !output.status.success() {
		let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
		return Err(OpenError::LaunchFailed(if stderr.is_empty() {
			format!("/usr/bin/open exited with {}", output.status)
		} else {
			stderr
		}));
	}
	Ok(resolved)
}

#[cfg(test)]
mod tests {
	use std::path::{Path, PathBuf};

	use super::{OpenError, OpenTarget, resolve_target_with, validate_link};

	#[test]
	fn allows_http_https_and_mailto_and_refuses_dangerous_schemes() {
		assert_eq!(
			validate_link("https://example.com/docs?q=1").unwrap(),
			Some("https://example.com/docs?q=1".into())
		);
		assert_eq!(
			validate_link("mailto:hello@example.com?subject=Hi&body=Test").unwrap(),
			Some("mailto:hello@example.com?subject=Hi&body=Test".into())
		);
		assert!(matches!(validate_link("file:///etc/passwd"), Err(OpenError::SchemeRefused(_))));
		assert!(matches!(validate_link("javascript:alert(1)"), Err(OpenError::SchemeRefused(_))));
		assert!(matches!(validate_link("ssh://user@host"), Err(OpenError::SchemeRefused(_))));
	}

	#[test]
	fn rejects_malformed_or_smuggled_urls() {
		assert!(matches!(
			validate_link("https://user:pass@example.com"),
			Err(OpenError::InvalidUrl(_))
		));
		assert!(matches!(
			validate_link("https://example.com/%0d%0aSet-Cookie:a=b"),
			Err(OpenError::InvalidUrl(_))
		));
		assert!(matches!(
			validate_link("mailto:hello@example.com?attach=/etc/passwd"),
			Err(OpenError::InvalidUrl(_))
		));
		assert!(matches!(validate_link("https://example.com:0/"), Err(OpenError::InvalidUrl(_))));
	}

	#[test]
	fn resolves_apps_and_well_known_folders_case_insensitively() {
		let home = Path::new("/Users/tester");
		let is_folder =
			|p: &Path| p == Path::new("/Users/tester/Downloads") || p == Path::new("/tmp");
		let list_dir = |p: &Path| {
			if p == Path::new("/System/Applications") {
				vec!["Notes.app".into(), "Calculator.app".into()]
			} else if p == Path::new("/Applications") {
				vec!["Safari.app".into()]
			} else {
				vec![]
			}
		};

		assert_eq!(
			resolve_target_with("safari", home, is_folder, list_dir).unwrap(),
			OpenTarget::App(PathBuf::from("/Applications/Safari.app"))
		);
		assert_eq!(
			resolve_target_with("Notes.app", home, is_folder, list_dir).unwrap(),
			OpenTarget::App(PathBuf::from("/System/Applications/Notes.app"))
		);
		assert_eq!(
			resolve_target_with("Downloads", home, is_folder, list_dir).unwrap(),
			OpenTarget::Folder(PathBuf::from("/Users/tester/Downloads"))
		);
		assert_eq!(
			resolve_target_with("/tmp", home, is_folder, list_dir).unwrap(),
			OpenTarget::Folder(PathBuf::from("/tmp"))
		);
		// Refused schemes never fall through to app lookup.
		assert!(matches!(
			resolve_target_with("file:///tmp", home, is_folder, list_dir),
			Err(OpenError::SchemeRefused(_))
		));
		// Traversal or arbitrary executable path is rejected.
		assert!(matches!(
			resolve_target_with("../Safari", home, is_folder, list_dir),
			Err(OpenError::NotFound(_))
		));
	}
}
