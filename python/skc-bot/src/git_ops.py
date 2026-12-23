"""Low-level git primitives with ephemeral PAT injection.

The PAT is supplied through `git --config-env=<header key>=ENVVAR`. Git
expands the env var inside the spawned process; the secret only appears in
the spawned process's environment, never in argv visible to other UIDs via
`/proc/<pid>/cmdline`. The env var is wiped from the parent after each call.

The agent can write the config and hooks of the clone pool and of its
worktree, and git runs the programs named there with its own environment. A
command that carries the PAT therefore never reads them: it runs in a private
git dir (`_private_git_dir`) against a remote URL chosen by the caller, and
`clone` builds the pool out of the agent's reach.

Used by:
- `skc_bot.sandbox.LocalGitTransport` for in-process git operations when no
  proxy is configured.
- `skc_bot.proxy.server` for proxied operations on the gh-proxy side.
"""

from __future__ import annotations

import base64
import logging
import os
import platform
import re
import signal
import subprocess
import tempfile
import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from skc_bot.config import child_environ

log = logging.getLogger(__name__)

# Per-call env var name. `git --config-env` reads the header value from this
# env entry inside the spawned process — never persisted into `.git/config`.
AUTH_ENV_VAR = "SKC_BOT_GIT_HTTP_AUTH"

_CRED_URL = re.compile(r"(https?://)([^:/@\s]+):([^@/\s]+)@")
_BAD_OBJECT_REF_RE = re.compile(
    r"(?:fatal: bad object (?P<bad>refs/[^\s]+)|error: (?P<invalid>refs/[^\s]+) does not point to a valid object!)"
)
_FETCH_PRUNE_REPAIR_ATTEMPTS = 8

_SHARED_SKC_GID = 2000
_AGENT_HOME = Path("/srv/agent-home")


def _slot_permissions_active(slot_uid: int | None) -> bool:
    return slot_uid is not None and platform.system() == "Linux" and os.geteuid() == 0


def _slot_subprocess_kwargs(slot_uid: int | None) -> dict[str, Any]:
    if not _slot_permissions_active(slot_uid):
        return {}
    assert slot_uid is not None
    return {"user": slot_uid, "group": slot_uid, "extra_groups": [_SHARED_SKC_GID], "umask": 0o002}


def _append_config(env: dict[str, str], key: str, value: str) -> None:
    count = int(env.get("GIT_CONFIG_COUNT", "0"))
    env[f"GIT_CONFIG_KEY_{count}"] = key
    env[f"GIT_CONFIG_VALUE_{count}"] = value
    env["GIT_CONFIG_COUNT"] = str(count + 1)


def git_env(safe_directory: Path | None = None) -> dict[str, str]:
    """Environment for the bot's own git commands: no secrets, no prompts, no repository hooks."""
    env = child_environ()
    env["GIT_TERMINAL_PROMPT"] = "0"
    _append_config(env, "core.hooksPath", os.devnull)
    if safe_directory is not None:
        _append_config(env, "safe.directory", str(safe_directory))
    return env


def github_remote_url(repo: str) -> str:
    """The only remote a PAT may be sent to for `repo`."""
    return f"https://github.com/{repo}.git"


def redact_credentials(text: str | None) -> str:
    """Strip `user:password@` from any embedded URL in `text`."""
    if not text:
        return text or ""
    return _CRED_URL.sub(r"\1***@", text)


def _redacted_cmd(cmd: list[str]) -> list[str]:
    return [redact_credentials(part) for part in cmd]


class GitCommandError(RuntimeError):
    """Wraps a failed git subprocess with credentials redacted from argv and stderr."""

    def __init__(self, cmd: list[str], returncode: int, stdout: str, stderr: str) -> None:
        self.returncode = returncode
        self.stdout = redact_credentials(stdout)
        self.stderr = redact_credentials(stderr)
        self.cmd = _redacted_cmd(cmd)
        msg = self.stderr.strip() or self.stdout.strip() or f"exit {returncode}"
        super().__init__(f"git {' '.join(self.cmd[1:])} failed: {msg}")


def _basic_auth_header(token: str) -> str:
    """Build the `Authorization: Basic …` header value for a PAT.

    GitHub accepts `x-access-token:<PAT>` over HTTPS Basic auth; that form
    works for fine-grained tokens, classic PATs, and GitHub App installation
    tokens alike.
    """
    raw = f"x-access-token:{token}".encode()
    return f"Authorization: Basic {base64.b64encode(raw).decode('ascii')}"


_DEFAULT_GIT_TIMEOUT_SECONDS = 120.0
"""Hard wall-clock cap on any one `git` invocation outside `git_time_limit`.

A hung child (auth prompt, network stall, server-side packfile generation
that never finishes) MUST NOT pin the calling thread forever.
"""

_git_deadline: ContextVar[float | None] = ContextVar("skc-bot_git_deadline", default=None)


@contextmanager
def git_time_limit(seconds: float) -> Iterator[None]:
    """Give all git commands run inside, also through `asyncio.to_thread`, `seconds` in total."""
    token = _git_deadline.set(time.monotonic() + seconds)
    try:
        yield
    finally:
        _git_deadline.reset(token)


def _run_process_group(cmd: list[str], *, timeout: float, **kwargs: Any) -> subprocess.CompletedProcess[str]:
    """`subprocess.run` whose timeout also kills what `cmd` started.

    git transfers data in child processes. They finish a slow download even
    after git itself is gone.
    """
    with subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, process_group=0, **kwargs
    ) as proc:
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except BaseException:
            with suppress(OSError):  # already gone
                os.killpg(proc.pid, signal.SIGKILL)
            raise
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _run_git(
    args: list[str],
    *,
    cwd: Path | None,
    token: str | None,
    config: Iterable[tuple[str, str]] = (),
    safe_directory: Path | None = None,
    user: int | None = None,
    group: int | None = None,
    extra_groups: list[int] | tuple[int, ...] | None = None,
    umask: int | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run `git <args>` with optional PAT injection via `--config-env`.

    With a `token`, `cwd` MUST NOT be a repository the agent can write (see
    the module docstring). The header is limited to github.com. `config`
    overrides the repository's own settings for this command.

    A returncode of 0 returns the populated `CompletedProcess`. Non-zero exit
    returns the same shape; callers either `_check` it or inspect manually
    (e.g. when probing for ref existence). Stdout/stderr are always
    credential-redacted before being returned.

    At the end of the enclosing `git_time_limit`, or after
    `_DEFAULT_GIT_TIMEOUT_SECONDS` without one, git and its helpers are killed
    and `GitCommandError` is raised with a synthetic returncode (124, matching
    coreutils `timeout`).
    """
    env = git_env(safe_directory)
    if user is not None and _AGENT_HOME.is_dir():
        env["HOME"] = str(_AGENT_HOME)
    for key, value in config:
        _append_config(env, key, value)

    cmd: list[str] = ["git"]
    if token:
        env[AUTH_ENV_VAR] = _basic_auth_header(token)
        cmd.extend(["--config-env", f"http.https://github.com/.extraHeader={AUTH_ENV_VAR}"])
    cmd.extend(args)
    log.debug("git", extra={"cmd": _redacted_cmd(cmd), "cwd": str(cwd) if cwd else None})
    deadline = _git_deadline.get()
    timeout = _DEFAULT_GIT_TIMEOUT_SECONDS if deadline is None else max(0.0, deadline - time.monotonic())
    subprocess_kwargs: dict[str, Any] = {}
    if user is not None:
        subprocess_kwargs["user"] = user
    if group is not None:
        subprocess_kwargs["group"] = group
    if extra_groups is not None:
        subprocess_kwargs["extra_groups"] = extra_groups
    if umask is not None:
        subprocess_kwargs["umask"] = umask
    try:
        proc = _run_process_group(cmd, timeout=timeout, cwd=str(cwd) if cwd else None, env=env, **subprocess_kwargs)
    except subprocess.TimeoutExpired as exc:
        # Re-raised as `GitCommandError` so callers don't have to special-case
        # `TimeoutExpired` alongside the regular non-zero-exit error path. 124
        # mirrors GNU `timeout`.
        stdout = redact_credentials(exc.stdout or "") if isinstance(exc.stdout, str) else ""
        stderr_msg = f"git timed out after {timeout:.0f}s: {' '.join(_redacted_cmd(cmd))}"
        raise GitCommandError(cmd, 124, stdout, stderr_msg) from exc
    if proc.stdout:
        proc.stdout = redact_credentials(proc.stdout)
    if proc.stderr:
        proc.stderr = redact_credentials(proc.stderr)
    return proc


def _check(proc: subprocess.CompletedProcess[str], cmd: list[str]) -> subprocess.CompletedProcess[str]:
    if proc.returncode != 0:
        raise GitCommandError(cmd, proc.returncode, proc.stdout, proc.stderr)
    return proc


def _git_dir(repo_dir: Path) -> Path | None:
    dot_git = repo_dir / ".git"
    if dot_git.is_dir():
        return dot_git
    if dot_git.is_file():
        try:
            text = dot_git.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        prefix = "gitdir:"
        if not text.startswith(prefix):
            return None
        git_dir = Path(text[len(prefix) :].strip())
        return git_dir if git_dir.is_absolute() else (repo_dir / git_dir).resolve()
    if (repo_dir / "HEAD").exists() and (repo_dir / "objects").is_dir():
        return repo_dir
    return None


def _common_git_dir(repo_dir: Path) -> Path:
    """The git dir that holds objects and refs, also when `repo_dir` is a worktree."""
    git_dir = _git_dir(repo_dir)
    if git_dir is None:
        raise GitCommandError(["git"], 128, "", f"not a git repository: {repo_dir}")
    try:
        return (git_dir / (git_dir / "commondir").read_text(encoding="utf-8").strip()).resolve()
    except FileNotFoundError:
        return git_dir


# Everything the pool's git dir stores except what makes git run programs or
# connect elsewhere: `config`, `hooks` and `info` stay behind.
_GIT_DATA = ("objects", "refs", "packed-refs", "logs", "shallow", "worktrees")


@contextmanager
def _private_git_dir(repo_dir: Path) -> Iterator[Path]:
    """Yield a temporary git dir over the data of `repo_dir`, with a config only we can write.

    Same layout as git's own `contrib/workdir/git-new-workdir`. Slots may read
    it (a push runs as the slot) but not change it.
    """
    common_dir = _common_git_dir(repo_dir)
    with tempfile.TemporaryDirectory(prefix=f"skc-bot-git-{common_dir.parent.name}-") as tmp:
        git_dir = Path(tmp)
        for name in _GIT_DATA:
            (git_dir / name).symlink_to(common_dir / name)
        (git_dir / "HEAD").write_text("ref: refs/heads/none\n", encoding="utf-8")
        (git_dir / "config").write_text("[core]\n\tbare = true\n", encoding="utf-8")
        git_dir.chmod(0o755)
        yield git_dir


def _remote_config(git_dir: Path, remote_url: str) -> list[tuple[str, str]]:
    """What `clone` wrote to the pool's config, plus a trusted remote URL."""
    config = [
        ("remote.origin.url", remote_url),
        ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"),
        ("remote.origin.tagOpt", "--no-tags"),
        # Detached maintenance would outlive the private git dir. The pool is
        # still maintained: every `git commit` the agent makes triggers it.
        ("gc.auto", "0"),
        ("maintenance.auto", "false"),
    ]
    if any((git_dir / "objects" / "pack").glob("*.promisor")):
        config += [("remote.origin.promisor", "true"), ("remote.origin.partialclonefilter", "blob:none")]
    return config


def _resolve_remote_url(repo_dir: Path, remote_url: str | None, token: str | None, **identity: Any) -> str:
    """`remote_url`, or the repository's own `origin` when there is no PAT to protect."""
    if remote_url is not None:
        return remote_url
    if token:
        raise ValueError("a token requires an explicit remote_url: the repository's origin is agent-writable")
    args = ["remote", "get-url", "origin"]
    return _check(_run_git(args, cwd=repo_dir, token=None, **identity), ["git", *args]).stdout.strip()


def _resolve_alternate_path(objects_dir: Path, raw: str) -> Path:
    path = Path(raw)
    if path.is_absolute():
        return path
    return (objects_dir / path).resolve()


def _prune_missing_alternates(repo_dir: Path) -> bool:
    """Drop object alternates that point at directories no longer mounted.

    The bot never configures alternates for pool clones. If one leaks in from
    an external git invocation and points at a temp directory, every later
    fetch emits warnings and refs whose objects lived only there become
    unreadable. Removing the dead alternate lets the repair path below delete
    those broken refs and recover the pool without recloning it.
    """
    git_dir = _git_dir(repo_dir)
    if git_dir is None:
        return False
    objects_dir = git_dir / "objects"
    alternates = objects_dir / "info" / "alternates"
    try:
        lines = alternates.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return False

    kept: list[str] = []
    changed = False
    for line in lines:
        raw = line.strip()
        if not raw:
            changed = True
            continue
        if _resolve_alternate_path(objects_dir, raw).is_dir():
            kept.append(line)
        else:
            changed = True

    if not changed:
        return False
    try:
        if kept:
            alternates.write_text("\n".join(kept) + "\n", encoding="utf-8")
        else:
            alternates.unlink()
    except OSError as exc:
        log.warning("failed to prune missing git alternates", extra={"repo_dir": str(repo_dir), "error": str(exc)})
        return False
    log.warning("pruned missing git alternates", extra={"repo_dir": str(repo_dir)})
    return True


def _is_safe_ref_name(ref: str) -> bool:
    if not ref.startswith("refs/"):
        return False
    if any(ch in ref for ch in "\0\r\n\t "):
        return False
    return all(part not in ("", ".", "..") for part in ref.split("/"))


def _bad_refs_from_fetch_output(output: str) -> tuple[str, ...]:
    refs: list[str] = []
    seen: set[str] = set()
    for match in _BAD_OBJECT_REF_RE.finditer(output):
        ref = match.group("bad") or match.group("invalid") or ""
        if ref in seen or not _is_safe_ref_name(ref):
            continue
        seen.add(ref)
        refs.append(ref)
    return tuple(refs)


def _worktrees_holding_refs(repo_dir: Path, refs: tuple[str, ...]) -> dict[str, list[str]]:
    """Map each ref in ``refs`` to the worktree paths whose ``HEAD`` is on it.

    A worktree that has the soon-to-be-deleted branch checked out keeps a
    stale ``HEAD`` pointer after ``update-ref -d`` succeeds in the shared
    refs store. The next ``git fetch`` then re-reports the same "bad object"
    error because git inspects every worktree's ``HEAD`` for connectivity.
    Removing the offending worktree (or running ``git worktree remove
    --force`` on it) clears that pointer so the fetch can recover.
    """
    if not refs:
        return {}
    proc = _run_git(["worktree", "list", "--porcelain"], cwd=repo_dir, token=None)
    if proc.returncode != 0:
        return {}
    refs_set = set(refs)
    by_ref: dict[str, list[str]] = {}
    current: dict[str, str] = {}

    def _flush() -> None:
        branch = current.get("branch")
        path = current.get("worktree")
        if branch in refs_set and path:
            by_ref.setdefault(branch, []).append(path)

    for line in proc.stdout.splitlines():
        if not line.strip():
            _flush()
            current.clear()
            continue
        key, _, val = line.partition(" ")
        if key and val:
            current[key] = val
    _flush()
    return by_ref


def _remove_worktrees(repo_dir: Path, paths: list[str]) -> None:
    for path in paths:
        proc = _run_git(["worktree", "remove", "--force", path], cwd=repo_dir, token=None)
        if proc.returncode != 0:
            log.warning(
                "failed to remove worktree during fetch repair",
                extra={"repo_dir": str(repo_dir), "worktree": path, "stderr": proc.stderr[:500]},
            )
            continue
        log.warning(
            "removed worktree during fetch repair",
            extra={"repo_dir": str(repo_dir), "worktree": path},
        )
    if paths:
        _run_git(["worktree", "prune"], cwd=repo_dir, token=None)


def _delete_bad_refs(repo_dir: Path, output: str) -> bool:
    bad_refs = _bad_refs_from_fetch_output(output)
    if not bad_refs:
        return False
    holding = _worktrees_holding_refs(repo_dir, bad_refs)
    changed = False
    for ref in bad_refs:
        worktrees = holding.get(ref) or []
        if worktrees:
            _remove_worktrees(repo_dir, worktrees)
            changed = True
        proc = _run_git(["update-ref", "-d", ref], cwd=repo_dir, token=None)
        if proc.returncode == 0:
            changed = True
            log.warning(
                "deleted invalid git ref during fetch repair",
                extra={"repo_dir": str(repo_dir), "git_ref": ref},
            )
            continue
        log.warning(
            "failed to delete invalid git ref during fetch repair",
            extra={"repo_dir": str(repo_dir), "git_ref": ref, "stderr": proc.stderr[:500]},
        )
    return changed


def _repair_fetch_prune_failure(repo_dir: Path, output: str) -> bool:
    pruned_alternates = _prune_missing_alternates(repo_dir)
    deleted_refs = _delete_bad_refs(repo_dir, output)
    return pruned_alternates or deleted_refs


# ---------- Public primitives ----------


def clone(target: Path, *, clone_url: str, default_branch: str, token: str | None) -> None:
    """Fresh `git clone --filter=blob:none` into `target`, which must not exist or be empty.

    Agents can write in the pool directory (`target.parent`) but not in the
    workspace root above it. The clone is built there and moved into place when
    it is complete.
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".clone-", dir=target.parent.parent) as tmp:
        staged = Path(tmp) / target.name
        args = [
            "clone",
            "--filter=blob:none",
            "--no-tags",
            "--branch",
            default_branch,
            "--",
            clone_url,
            str(staged),
        ]
        _check(_run_git(args, cwd=None, token=token), ["git", *args])
        try:
            staged.rename(target)
        except OSError as exc:
            raise GitCommandError(["git", *args], 128, "", f"cannot move the clone to {target}: {exc}") from exc


def fetch_prune(repo_dir: Path, *, token: str | None, remote_url: str | None = None) -> None:
    """`git fetch --prune origin` on the shared pool clone.

    Pool clones are long-lived. If a transient git object alternate leaks into
    the pool and later disappears, `git fetch` can fail before it has a chance
    to refresh from origin because a local ref points at an object that only
    existed in that missing alternate. Repair that exact corruption in-place:
    drop dead alternates, delete refs Git already reported as invalid, then
    retry the fetch.
    """
    args = ["fetch", "--prune", "origin"]
    remote_url = _resolve_remote_url(repo_dir, remote_url, token)
    _prune_missing_alternates(repo_dir)
    last_proc: subprocess.CompletedProcess[str] | None = None
    with _private_git_dir(repo_dir) as git_dir:
        config = _remote_config(git_dir, remote_url)
        for _ in range(_FETCH_PRUNE_REPAIR_ATTEMPTS):
            proc = _run_git(args, cwd=git_dir, token=token, config=config)
            if proc.returncode == 0:
                return
            last_proc = proc
            output = f"{proc.stderr}\n{proc.stdout}"
            if not _repair_fetch_prune_failure(git_dir, output):
                _check(proc, ["git", *args])
    assert last_proc is not None
    _check(last_proc, ["git", *args])


def fetch_ref(repo_dir: Path, ref: str, *, token: str | None, remote_url: str | None = None) -> None:
    """`git fetch origin <ref>`, best-effort: a fetch that fails or times out is only logged."""
    args = ["fetch", "--", "origin", ref]
    remote_url = _resolve_remote_url(repo_dir, remote_url, token)
    with _private_git_dir(repo_dir) as git_dir:
        try:
            _check(_run_git(args, cwd=git_dir, token=token, config=_remote_config(git_dir, remote_url)), ["git", *args])
        except GitCommandError as exc:
            log.debug("fetch_ref non-fatal failure", extra={"ref": ref, "stderr": exc.stderr})


@dataclass(slots=True, frozen=True)
class PushResult:
    head: str
    branch: str


@dataclass(slots=True, frozen=True)
class DirtyState:
    """Summary of the workspace's uncommitted + unpushed state.

    `uncommitted` counts entries from `git status --porcelain`. `unpushed`
    counts commits in `HEAD` not reachable from any `origin/*` ref — i.e.
    commits that would be lost if the workspace were thrown away. `summary`
    is a human-friendly multi-line description for embedding in a reminder
    prompt; empty when both counts are zero.
    """

    uncommitted: int
    unpushed: int
    summary: str

    @property
    def is_dirty(self) -> bool:
        return self.uncommitted > 0 or self.unpushed > 0


class HeadDriftError(GitCommandError):
    """Raised when `expected_head` no longer matches the current HEAD.

    Defends against an attacker landing a commit between the orchestrator's
    preflight gates and the actual push.
    """


def rev_parse_head(
    repo_dir: Path,
    *,
    safe_directory: Path | None = None,
    user: int | None = None,
    group: int | None = None,
    extra_groups: list[int] | tuple[int, ...] | None = None,
    umask: int | None = None,
) -> str:
    """Return the SHA of HEAD or raise GitCommandError."""
    args = ["rev-parse", "HEAD"]
    proc = _run_git(
        args,
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        user=user,
        group=group,
        extra_groups=extra_groups,
        umask=umask,
    )
    if proc.returncode != 0:
        raise GitCommandError(["git", *args], proc.returncode, proc.stdout, proc.stderr)
    return proc.stdout.strip()


def inspect_dirty_state(
    repo_dir: Path,
    *,
    slot_uid: int | None = None,
    safe_directory: Path | None = None,
) -> DirtyState:
    """Probe the worktree at `repo_dir` for uncommitted/unpushed work.

    Returns a {@link DirtyState}. Errors from the underlying git invocations
    are swallowed — the caller treats "we couldn't tell" as clean so a broken
    git binary can't pin the agent in a reminder loop forever.
    """
    slot_kwargs = _slot_subprocess_kwargs(slot_uid)
    uncommitted = 0
    uncommitted_sample: list[str] = []
    status = _run_git(
        ["status", "--porcelain=v1", "--untracked-files=normal"],
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        **slot_kwargs,
    )
    if status.returncode == 0 and status.stdout.strip():
        lines = status.stdout.splitlines()
        uncommitted = len(lines)
        uncommitted_sample = lines[:10]

    unpushed = 0
    unpushed_sample: list[str] = []
    count = _run_git(
        ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"],
        cwd=repo_dir,
        token=None,
        safe_directory=safe_directory,
        **slot_kwargs,
    )
    if count.returncode == 0:
        try:
            unpushed = int(count.stdout.strip() or "0")
        except ValueError:
            unpushed = 0
    if unpushed > 0:
        log_proc = _run_git(
            ["log", f"--max-count={min(unpushed, 5)}", "--oneline", "HEAD", "--not", "--remotes=origin"],
            cwd=repo_dir,
            token=None,
            safe_directory=safe_directory,
            **slot_kwargs,
        )
        if log_proc.returncode == 0:
            unpushed_sample = [line for line in log_proc.stdout.splitlines() if line.strip()]

    if uncommitted == 0 and unpushed == 0:
        return DirtyState(uncommitted=0, unpushed=0, summary="")

    parts: list[str] = []
    if uncommitted:
        more = f"\n… and {uncommitted - len(uncommitted_sample)} more" if uncommitted > len(uncommitted_sample) else ""
        parts.append(f"Uncommitted changes ({uncommitted}):\n" + "\n".join(uncommitted_sample) + more)
    if unpushed:
        log_text = "\n".join(unpushed_sample) if unpushed_sample else "(no log available)"
        parts.append(f"Unpushed commits ({unpushed}):\n{log_text}")
    return DirtyState(uncommitted=uncommitted, unpushed=unpushed, summary="\n\n".join(parts))


def push(
    repo_dir: Path,
    *,
    branch: str,
    expected_head: str | None,
    token: str | None,
    remote_url: str | None = None,
    slot_uid: int | None = None,
    safe_directory: Path | None = None,
) -> PushResult:
    """`git push --force-with-lease=<ref>:<sha> origin <head>:refs/heads/<branch>` for `repo_dir`.

    The lease is pinned to whatever SHA the local `refs/remotes/origin/<branch>`
    currently records — i.e. what the workspace last fetched. The push only
    succeeds if origin's `<branch>` still matches that SHA, so a parallel
    writer to the same ref (between our last fetch and this push) is detected
    and refused even when the push is a fast-forward of HEAD. For a brand-new
    branch the local remote-tracking ref is absent, so the lease expects "no
    ref on origin" (empty expected value).

    `--force-with-lease` (vs plain `--force`) lets us recover from local
    history rewrites (e.g. the agent doing `git commit --amend --reset-author
    --no-edit` to fix author identity) while still refusing the push if origin
    has moved since our last fetch — i.e. it never clobbers work the bot
    didn't see.

    When `expected_head` is supplied, this verifies the *local* HEAD matches
    before pushing — anything else means an unexpected commit raced in inside
    our own worktree between the orchestrator's preflight and this call, and
    the push is aborted with `HeadDriftError`. This is a separate concern from
    `--force-with-lease`, which compares against the remote ref.
    """
    slot_kwargs = _slot_subprocess_kwargs(slot_uid)
    git_safe_directory = safe_directory
    if git_safe_directory is None and slot_kwargs:
        git_safe_directory = repo_dir

    head = rev_parse_head(repo_dir, safe_directory=git_safe_directory, **slot_kwargs)
    if expected_head and head != expected_head:
        raise HeadDriftError(
            ["git", "push"],
            128,
            "",
            f"HEAD changed since preflight ({expected_head[:12]} → {head[:12]}); aborting push.",
        )
    identity: dict[str, Any] = {"safe_directory": git_safe_directory, **slot_kwargs}
    remote_url = _resolve_remote_url(repo_dir, remote_url, token, **identity)
    # Probe the local remote-tracking ref. Missing → first push; we pin the
    # lease to the empty value so the push only succeeds if origin still has
    # no `<branch>`. Present → pin to that SHA.
    probe = _run_git(
        ["rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}"], cwd=repo_dir, token=None, **identity
    )
    expected_remote = probe.stdout.strip() if probe.returncode == 0 else ""
    lease = f"--force-with-lease=refs/heads/{branch}:{expected_remote}"
    # The SHA, not the branch name: publish exactly what the caller's gates checked.
    args = ["push", lease, "origin", f"{head}:refs/heads/{branch}"]
    with _private_git_dir(repo_dir) as git_dir:
        config = _remote_config(git_dir, remote_url)
        proc = _run_git(args, cwd=git_dir, token=token, config=config, safe_directory=git_dir, **slot_kwargs)
    _check(proc, ["git", *args])
    # `--set-upstream` would have written to the private config. Best effort: the push is already done.
    with suppress(GitCommandError):
        for key, value in (("remote", "origin"), ("merge", f"refs/heads/{branch}")):
            _run_git(["config", f"branch.{branch}.{key}", value], cwd=repo_dir, token=None, **identity)
    return PushResult(head=head, branch=branch)


__all__ = [
    "AUTH_ENV_VAR",
    "DirtyState",
    "GitCommandError",
    "HeadDriftError",
    "PushResult",
    "clone",
    "fetch_prune",
    "fetch_ref",
    "git_env",
    "git_time_limit",
    "github_remote_url",
    "inspect_dirty_state",
    "push",
    "redact_credentials",
    "rev_parse_head",
]
