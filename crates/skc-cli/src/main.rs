//! Thin native Rust CLI frontend (`skc-fast`) for the shared SKC multi-session
//! daemon.
//!
//! Achieves sub-20ms time-to-first-input and ~3–5 MB client RSS by handling
//! local fast-paths (`--version`, `--help`, daemon
//! `ping`/`stats`/`sessions`/`stop`) and interactive/prompt streaming directly
//! over the shared daemon's Unix Domain Socket, while falling back cleanly
//! to the full Bun `skc` CLI for standalone or administrative subcommands.

#[cfg(unix)]
use std::io::{self, BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(unix)]
use std::path::Path;
#[cfg(unix)]
use std::process::Stdio;
#[cfg(unix)]
use std::thread;
#[cfg(unix)]
use std::time::{Duration, Instant};
use std::{
	env,
	path::PathBuf,
	process::{Command, ExitCode},
};

#[cfg(unix)]
use serde_json::{Value, json};

const VERSION: &str = env!("CARGO_PKG_VERSION");
#[cfg(unix)]
const SOCKET_ENV: &str = "SKC_SESSION_DAEMON_SOCKET";
#[cfg(unix)]
const AGENT_DIR_ENV: &str = "SKC_AGENT_DIR";
const FALLBACK_BIN_ENV: &str = "SKC_BUN_BIN";
#[cfg(unix)]
const DAEMON_START_TIMEOUT: Duration = Duration::from_secs(12);

const HELP_TEXT: &str = "\
Sayknow-CLI thin native client (skc-fast)

Usage:
  skc-fast                         Start fast interactive session via shared daemon
  skc-fast -p <prompt>             Run a single prompt via shared daemon and stream output
  skc-fast ping                    Ping the running shared session daemon
  skc-fast stats [--json]          Print daemon PID, session count, and memory footprint
  skc-fast sessions [--json]       List live sessions hosted by the shared daemon
  skc-fast stop                    Gracefully stop the running shared session daemon
  skc-fast --standalone [args...]  Exec into the full standalone Bun SKC CLI

Options:
  --socket <path>                  Override daemon Unix socket path
  --model <pattern>                Model override for new session
  --session <id>                   Attach prompt to an existing daemon session
  --no-session                     Create an ephemeral in-memory session
  --no-tools                       Disable tools for the created session
  --no-skills                      Disable skills for the created session
  --no-lsp                         Disable LSP for the created session
  -j, --json                       Emit raw JSON responses
  -v, --version                    Print version and exit
  -h, --help                       Show this help
";

#[derive(Debug, Default)]
#[cfg_attr(not(unix), allow(dead_code))]
struct CliOptions {
	socket:     Option<PathBuf>,
	model:      Option<String>,
	session_id: Option<String>,
	prompt:     Option<String>,
	no_session: bool,
	no_tools:   bool,
	no_skills:  bool,
	no_lsp:     bool,
	json:       bool,
	standalone: bool,
	command:    Option<String>,
	rest:       Vec<String>,
}

#[cfg(unix)]
fn default_socket_path() -> PathBuf {
	if let Ok(explicit) = env::var(SOCKET_ENV) {
		let trimmed = explicit.trim();
		if !trimmed.is_empty() {
			return PathBuf::from(trimmed);
		}
	}
	if let Ok(agent_dir) = env::var(AGENT_DIR_ENV) {
		let trimmed = agent_dir.trim();
		if !trimmed.is_empty() {
			return PathBuf::from(trimmed)
				.join("run")
				.join("session-daemon.sock");
		}
	}
	let home = env::var("HOME").unwrap_or_else(|_| ".".to_owned());
	PathBuf::from(home)
		.join(".skc")
		.join("agent")
		.join("run")
		.join("session-daemon.sock")
}

fn parse_args(args: &[String]) -> CliOptions {
	let mut opts = CliOptions::default();
	let mut i = 0;
	while i < args.len() {
		let arg = &args[i];
		match arg.as_str() {
			"--standalone" => {
				opts.standalone = true;
			},
			"--socket" if i + 1 < args.len() => {
				opts.socket = Some(PathBuf::from(&args[i + 1]));
				i += 1;
			},
			"--model" if i + 1 < args.len() => {
				opts.model = Some(args[i + 1].clone());
				i += 1;
			},
			"--session" if i + 1 < args.len() => {
				opts.session_id = Some(args[i + 1].clone());
				i += 1;
			},
			"-p" | "--print" if i + 1 < args.len() => {
				opts.prompt = Some(args[i + 1].clone());
				i += 1;
			},
			"--no-session" => opts.no_session = true,
			"--no-tools" => opts.no_tools = true,
			"--no-skills" => opts.no_skills = true,
			"--no-lsp" => opts.no_lsp = true,
			"-j" | "--json" => opts.json = true,
			_ if opts.command.is_none() && !arg.starts_with('-') => {
				opts.command = Some(arg.clone());
			},
			_ => opts.rest.push(arg.clone()),
		}
		i += 1;
	}
	opts
}

fn is_passthru_subcommand(cmd: &str) -> bool {
	matches!(
		cmd,
		"blueprint"
			| "config"
			| "coordinator"
			| "daemon"
			| "gc" | "harness"
			| "lab"
			| "local-provider"
			| "mcp"
			| "mcp-serve"
			| "migrate"
			| "night"
			| "notify"
			| "octo"
			| "plugin"
			| "read"
			| "sdk"
			| "serve"
			| "session"
			| "setup"
			| "skills"
			| "sonar"
			| "state"
			| "telegram"
			| "update"
			| "voyage"
			| "web-search"
			| "antigravity"
			| "completion"
	)
}

fn resolve_bun_fallback_cmd() -> (String, Vec<String>) {
	if let Ok(explicit) = env::var(FALLBACK_BIN_ENV) {
		let trimmed = explicit.trim();
		if !trimmed.is_empty() {
			return (trimmed.to_owned(), Vec::new());
		}
	}
	// If running from inside the Sayknow_CLI source repo, prefer local src/cli.ts
	// via bun.
	if let Ok(cwd) = env::current_dir() {
		let local_entry = cwd.join("packages/coding-agent/src/cli.ts");
		if local_entry.is_file() {
			return ("bun".to_owned(), vec![
				"--cwd=packages/coding-agent".to_owned(),
				"src/cli.ts".to_owned(),
			]);
		}
	}
	("skc".to_owned(), Vec::new())
}

fn exec_fallback(raw_args: &[String]) -> ExitCode {
	let (program, mut prefix) = resolve_bun_fallback_cmd();
	for arg in raw_args {
		if arg != "--standalone" {
			prefix.push(arg.clone());
		}
	}
	#[cfg(unix)]
	{
		let err = Command::new(&program).args(&prefix).exec();
		eprintln!("skc-fast: failed to exec {program}: {err}");
		ExitCode::from(127)
	}
	#[cfg(not(unix))]
	{
		match Command::new(&program).args(&prefix).status() {
			Ok(status) => ExitCode::from(u8::try_from(status.code().unwrap_or(1)).unwrap_or(1)),
			Err(err) => {
				eprintln!("skc-fast: failed to launch {program}: {err}");
				ExitCode::from(127)
			},
		}
	}
}

#[cfg(unix)]
fn send_single_request(socket_path: &Path, request: &Value) -> io::Result<Value> {
	let mut stream = UnixStream::connect(socket_path)?;
	stream.set_read_timeout(Some(Duration::from_secs(30)))?;
	let mut payload = serde_json::to_string(request).map_err(io::Error::other)?;
	payload.push('\n');
	stream.write_all(payload.as_bytes())?;
	stream.flush()?;

	let mut reader = BufReader::new(stream);
	let mut line = String::new();
	reader.read_line(&mut line)?;
	if line.trim().is_empty() {
		return Err(io::Error::new(
			io::ErrorKind::UnexpectedEof,
			"Daemon closed socket without replying",
		));
	}
	serde_json::from_str(line.trim()).map_err(io::Error::other)
}

#[cfg(unix)]
fn is_daemon_alive(socket_path: &Path) -> bool {
	send_single_request(socket_path, &json!({ "id": 1, "op": "ping" }))
		.ok()
		.and_then(|v| v.get("ev").and_then(Value::as_str).map(|s| s == "pong"))
		.unwrap_or(false)
}

#[cfg(unix)]
fn ensure_daemon_running(socket_path: &Path) -> io::Result<()> {
	if is_daemon_alive(socket_path) {
		return Ok(());
	}
	let (program, mut args) = resolve_bun_fallback_cmd();
	args.push("serve".to_owned());
	args.push("--socket".to_owned());
	args.push(socket_path.to_string_lossy().into_owned());
	let _child = Command::new(&program)
		.args(&args)
		.stdin(Stdio::null())
		.stdout(Stdio::null())
		.stderr(Stdio::null())
		.spawn()?;

	let deadline = Instant::now() + DAEMON_START_TIMEOUT;
	while Instant::now() < deadline {
		if is_daemon_alive(socket_path) {
			return Ok(());
		}
		thread::sleep(Duration::from_millis(40));
	}
	Err(io::Error::new(
		io::ErrorKind::TimedOut,
		format!("Timed out waiting for SKC session daemon at {}", socket_path.display()),
	))
}

#[cfg(unix)]
fn create_daemon_session(socket_path: &Path, opts: &CliOptions) -> io::Result<String> {
	let cwd = env::current_dir()
		.unwrap_or_else(|_| PathBuf::from("."))
		.to_string_lossy()
		.into_owned();
	let mut req = json!({
		"id": 1,
		"op": "create_session",
		"cwd": cwd,
		"noSession": opts.no_session,
		"noTools": opts.no_tools,
		"noSkills": opts.no_skills,
		"noLsp": opts.no_lsp,
	});
	if let Some(model) = &opts.model {
		req["model"] = Value::String(model.clone());
	}
	let resp = send_single_request(socket_path, &req)?;
	if resp.get("ev").and_then(Value::as_str) == Some("session_created")
		&& let Some(sid) = resp.get("sessionId").and_then(Value::as_str)
	{
		return Ok(sid.to_owned());
	}
	let msg = resp
		.get("message")
		.and_then(Value::as_str)
		.unwrap_or("Failed to create session");
	Err(io::Error::other(msg))
}

#[cfg(unix)]
fn stream_prompt(socket_path: &Path, session_id: &str, text: &str) -> io::Result<bool> {
	let mut stream = UnixStream::connect(socket_path)?;
	let mut payload = serde_json::to_string(&json!({
		"id": 1,
		"op": "prompt",
		"sessionId": session_id,
		"text": text,
	}))
	.map_err(io::Error::other)?;
	payload.push('\n');
	stream.write_all(payload.as_bytes())?;
	stream.flush()?;

	let mut reader = BufReader::new(stream);
	let mut stdout = io::stdout().lock();
	let mut stderr = io::stderr().lock();
	let mut line = String::new();
	let mut printed_any = false;
	loop {
		line.clear();
		let n = reader.read_line(&mut line)?;
		if n == 0 {
			break;
		}
		let trimmed = line.trim();
		if trimmed.is_empty() {
			continue;
		}
		let Ok(ev) = serde_json::from_str::<Value>(trimmed) else {
			continue;
		};
		match ev.get("ev").and_then(Value::as_str) {
			Some("delta") => {
				if let Some(chunk) = ev.get("text").and_then(Value::as_str) {
					stdout.write_all(chunk.as_bytes())?;
					stdout.flush()?;
					printed_any = true;
				}
			},
			Some("tool_start") => {
				if let Some(tool) = ev.get("toolName").and_then(Value::as_str) {
					writeln!(stderr, "[tool:start] {tool}")?;
				}
			},
			Some("tool_end") => {
				if let Some(tool) = ev.get("toolName").and_then(Value::as_str) {
					let failed = ev.get("isError").and_then(Value::as_bool).unwrap_or(false);
					writeln!(stderr, "[tool:{}] {tool}", if failed { "error" } else { "done" })?;
				}
			},
			Some("turn_done") => {
				if printed_any {
					writeln!(stdout)?;
					stdout.flush()?;
				}
				let ok = ev.get("ok").and_then(Value::as_bool).unwrap_or(false);
				if !ok && let Some(err) = ev.get("error").and_then(Value::as_str) {
					writeln!(stderr, "Error: {err}")?;
				}
				return Ok(ok);
			},
			Some("error") => {
				let msg = ev
					.get("message")
					.and_then(Value::as_str)
					.unwrap_or("Unknown daemon error");
				writeln!(stderr, "Error: {msg}")?;
				return Ok(false);
			},
			_ => {},
		}
	}
	Ok(false)
}

#[cfg(unix)]
fn run_interactive_repl(socket_path: &Path, opts: &CliOptions) -> io::Result<ExitCode> {
	let mut stdout = io::stdout();
	writeln!(stdout, "SKC fast client v{VERSION} (shared daemon mode)")?;
	stdout.flush()?;

	let mut active_session_id = opts.session_id.clone();
	let stdin = io::stdin();
	let mut line = String::new();
	loop {
		write!(stdout, "\nskc > ")?;
		stdout.flush()?;
		line.clear();
		if stdin.read_line(&mut line)? == 0 {
			break;
		}
		let input = line.trim();
		if input.is_empty() {
			continue;
		}
		if matches!(input, "/quit" | "/exit" | "exit") {
			break;
		}
		if input == "/stats" {
			match send_single_request(socket_path, &json!({ "id": 1, "op": "stats" })) {
				Ok(v) => writeln!(stdout, "{v}")?,
				Err(err) => writeln!(stdout, "daemon not running: {err}")?,
			}
			continue;
		}
		if input == "/sessions" {
			match send_single_request(socket_path, &json!({ "id": 1, "op": "list_sessions" })) {
				Ok(v) => writeln!(stdout, "{v}")?,
				Err(err) => writeln!(stdout, "daemon not running: {err}")?,
			}
			continue;
		}
		if input == "/new" {
			active_session_id = None;
			writeln!(stdout, "Next prompt will start a fresh session.")?;
			continue;
		}

		ensure_daemon_running(socket_path)?;
		let sid = if let Some(existing) = &active_session_id {
			existing.clone()
		} else {
			let created = create_daemon_session(socket_path, opts)?;
			active_session_id = Some(created.clone());
			created
		};
		let _ok = stream_prompt(socket_path, &sid, input)?;
	}

	if opts.no_session
		&& let Some(sid) = active_session_id
	{
		let _ = send_single_request(
			socket_path,
			&json!({ "id": 1, "op": "close_session", "sessionId": sid }),
		);
	}
	Ok(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
	let raw_args: Vec<String> = env::args().skip(1).collect();
	if raw_args
		.first()
		.is_some_and(|a| matches!(a.as_str(), "-v" | "--version"))
	{
		println!("skc/{VERSION}");
		return ExitCode::SUCCESS;
	}
	if raw_args
		.first()
		.is_some_and(|a| matches!(a.as_str(), "-h" | "--help" | "help"))
	{
		print!("{HELP_TEXT}");
		return ExitCode::SUCCESS;
	}

	let opts = parse_args(&raw_args);
	if opts.standalone {
		return exec_fallback(&raw_args);
	}
	if let Some(cmd) = &opts.command
		&& is_passthru_subcommand(cmd)
	{
		return exec_fallback(&raw_args);
	}

	#[cfg(not(unix))]
	{
		return exec_fallback(&raw_args);
	}

	#[cfg(unix)]
	{
		let socket_path = opts.socket.clone().unwrap_or_else(default_socket_path);
		if let Some(cmd) = opts.command.as_deref() {
			match cmd {
				"ping" | "stats" | "sessions" | "stop" => {
					let op = match cmd {
						"ping" => "ping",
						"stats" => "stats",
						"sessions" => "list_sessions",
						"stop" => "shutdown",
						_ => unreachable!(),
					};
					match send_single_request(&socket_path, &json!({ "id": 1, "op": op })) {
						Ok(resp) => {
							if opts.json {
								println!("{resp}");
							} else if resp.get("ev").and_then(Value::as_str) == Some("stats") {
								println!(
									"running pid={} sessions={} clients={} rss={}MB heap={}MB",
									resp.get("pid").and_then(Value::as_u64).unwrap_or(0),
									resp
										.get("sessionCount")
										.and_then(Value::as_u64)
										.unwrap_or(0),
									resp.get("clientCount").and_then(Value::as_u64).unwrap_or(0),
									resp.get("rssMb").and_then(Value::as_f64).unwrap_or(0.0),
									resp
										.get("heapUsedMb")
										.and_then(Value::as_f64)
										.unwrap_or(0.0),
								);
							} else {
								println!("{resp}");
							}
							return ExitCode::SUCCESS;
						},
						Err(err) => {
							if opts.json {
								println!("{}", json!({ "running": false, "error": err.to_string() }));
							} else {
								eprintln!(
									"skc-fast: daemon not reachable at {}: {err}",
									socket_path.display()
								);
							}
							return ExitCode::from(1);
						},
					}
				},
				_ => {},
			}
		}

		if let Some(prompt_text) = &opts.prompt {
			if let Err(err) = ensure_daemon_running(&socket_path) {
				eprintln!("skc-fast: {err}");
				return ExitCode::from(1);
			}
			let sid = match &opts.session_id {
				Some(existing) => existing.clone(),
				None => match create_daemon_session(&socket_path, &opts) {
					Ok(id) => id,
					Err(err) => {
						eprintln!("skc-fast: {err}");
						return ExitCode::from(1);
					},
				},
			};
			let ok = match stream_prompt(&socket_path, &sid, prompt_text) {
				Ok(status) => status,
				Err(err) => {
					eprintln!("skc-fast: {err}");
					false
				},
			};
			if opts.session_id.is_none() && opts.no_session {
				let _ = send_single_request(
					&socket_path,
					&json!({ "id": 2, "op": "close_session", "sessionId": sid }),
				);
			}
			return if ok {
				ExitCode::SUCCESS
			} else {
				ExitCode::from(1)
			};
		}

		match run_interactive_repl(&socket_path, &opts) {
			Ok(code) => code,
			Err(err) => {
				eprintln!("skc-fast: {err}");
				ExitCode::from(1)
			},
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_prompt_and_flags() {
		let args: Vec<String> = [
			"-p",
			"hello world",
			"--socket",
			"/tmp/test.sock",
			"--model",
			"opus",
			"--no-session",
			"--json",
		]
		.iter()
		.map(|s| (*s).to_owned())
		.collect();
		let opts = parse_args(&args);
		assert_eq!(opts.prompt.as_deref(), Some("hello world"));
		assert_eq!(opts.socket, Some(PathBuf::from("/tmp/test.sock")));
		assert_eq!(opts.model.as_deref(), Some("opus"));
		assert!(opts.no_session);
		assert!(opts.json);
	}

	#[test]
	fn recognizes_passthru_subcommands() {
		assert!(is_passthru_subcommand("mcp-serve"));
		assert!(is_passthru_subcommand("blueprint"));
		assert!(!is_passthru_subcommand("ping"));
		assert!(!is_passthru_subcommand("stats"));
	}
}
