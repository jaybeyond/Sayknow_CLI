"""Per-issue workspace lifecycle: clone pool + git worktrees.

The remote-facing git operations (clone, fetch, push) go through a pluggable
`GitTransport` so a deploy can keep the PAT entirely in a separate `gh-proxy`
container. The default `LocalGitTransport` runs git in-process with ephemeral
PAT injection via `--config-env` (see `skc_bot.git_ops`); the `ProxyGitTransport`
in `skc_bot.proxy_client` forwards the same set of operations over HMAC RPC.

Per-issue worktree add/remove stays local — those operations only touch the
shared on-disk pool clone, no remote authentication required.

Permission model
----------------
There are four ownership zones on disk; do not let them blur:

1. **Workspace tree** (`/data/workspaces/<key>/`, including `repo/`,
   `.skc-session/`, `context/`, `artifacts/`, `.skc-tmp/`, `.skc-xdg`):
   single-owner. Owned by the active slot UID/GID (`skc-N`) when slot
   isolation is enabled, otherwise by the orchestrator's own UID/GID. Modes
   stay `u=rwX,g=rwX,o=` (effectively `0770` dirs / `0660` files). The
   orchestrator (root) reads/writes via uid-0 bypass when it must, and drops
   to the slot for any subprocess that touches paths the agent will revisit.
   `ensure_workspace` + `_chown_workspace` are the single point of truth for
   this zone — no other helper sets ownership inside `ws_root`.
2. **Clone pool** (`/data/workspaces/_pool/<owner>__<repo>/`): genuinely
   multi-slot. Owned by `root:skc` (gid 2000) with setgid `02770`; cross-slot
   writes are bridged by `_share_git_metadata_with_slots`.
3. **Language tool caches** (`/data/cache/{cargo,cargo-target,rustup,bun-cache}`):
   multi-slot. Owned by `root:skc` with setgid `02770`; provisioned by
   `entrypoint.sh`.
4. **Agent HOME template** (`/srv/agent-home`): read-only, `root:root`
   `0755/0644`.

Bun's install cache stays workspace-private (zone 1) on purpose — bun
chmod/utimes its own cache root, which breaks any shared-cache scheme.
"""

from __future__ import annotations

import contextlib
import functools
import hashlib
import logging
import os
import platform
import re
import secrets
import shutil
import signal
import stat
import subprocess
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Concatenate, ParamSpec, Protocol, TypeVar

from skc_bot.git_ops import (
    GitCommandError,
    PushResult,
    _check,
    _run_git,
    github_remote_url,
    redact_credentials,
)
from skc_bot.git_ops import (
    clone as git_clone,
)
from skc_bot.git_ops import (
    fetch_prune as git_fetch_prune,
)
from skc_bot.git_ops import (
    fetch_ref as git_fetch_ref,
)
from skc_bot.git_ops import (
    push as git_push,
)
from skc_bot.natives_cache import CacheHit, NativesCache
from skc_bot.natives_cache import compute_key as natives_compute_key

log = logging.getLogger(__name__)

P = ParamSpec("P")
R = TypeVar("R")


@dataclass(slots=True)
class Workspace:
    """Resolved per-issue scratch space."""

    root: Path
    repo_dir: Path
    session_dir: Path
    context_dir: Path
    artifacts_dir: Path
    branch: str
    repo_full_name: str
    issue_number: int

    @property
    def repro_dir(self) -> Path:
        return self.context_dir / "repro"

    @property
    def workspace_key(self) -> str:
        return workspace_key(self.repo_full_name, self.issue_number)


def _slug(text: str, *, length: int = 40) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    if not cleaned:
        cleaned = "issue"
    return cleaned[:length]


def _short_hex(seed: str | None = None) -> str:
    if seed:
        return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:8]
    return secrets.token_hex(4)


def workspace_key(repo: str, number: int) -> str:
    return f"{repo.replace('/', '__')}__{number}"


def _safe_directory_env(repo_dir: Path) -> dict[str, str]:
    """Return a Git config env overlay whitelisting ``repo_dir`` as safe."""
    return {
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "safe.directory",
        "GIT_CONFIG_VALUE_0": str(repo_dir),
    }


def make_branch(*, issue_number: int, title: str, seed: str | None = None) -> str:
    return f"farm/{_short_hex(seed or f'{issue_number}-{title}')}/{_slug(title or f'issue-{issue_number}')}"


def _branch_family(branch: str) -> str | None:
    """The `farm/<hex>` part of a branch from `make_branch`. A rename keeps it."""
    prefix, _, rest = branch.partition("/")
    hex_part, _, slug = rest.partition("/")
    return f"{prefix}/{hex_part}" if prefix == "farm" and hex_part and slug else None


_BRANCH_SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


def validate_branch_slug(slug: object) -> str:
    """Return ``slug`` if it is a valid kebab-case branch slug, else raise.

    Rules: 1-50 chars, only ``[a-z0-9-]``, no leading/trailing hyphen, no
    double hyphen. Raises ``ValueError`` otherwise.
    """
    if not isinstance(slug, str) or not _BRANCH_SLUG_RE.fullmatch(slug) or len(slug) > 50:
        raise ValueError(
            f"invalid branch slug {slug!r}: expected kebab-case [a-z0-9-], 1-50 chars, no leading/trailing/double hyphen"
        )
    return slug


def rename_workspace_branch(
    workspace: Workspace,
    new_slug: str,
    *,
    pr_number: int | None = None,
    slot_uid: int | None = None,
) -> str:
    """Rename the workspace's local branch to ``farm/<hex>/<new_slug>``.

    The 8-hex disambiguator stays untouched; only the trailing slug after
    the second `/` changes. Runs ``git branch -m`` inside the worktree
    (which updates the shared refs in the pool) and mutates
    ``workspace.branch`` in place.

    Idempotent when the computed branch already matches ``workspace.branch``.
    Raises ``ValueError`` for syntactically invalid slugs or for a
    workspace whose branch isn't on the ``farm/<hex>/<slug>`` shape.
    Raises ``GitCommandError`` if the underlying ``git`` invocation fails
    (e.g. the target branch name is already taken).

    When ``pr_number`` is provided (non-None), the rename is a no-op: an
    open PR on origin still tracks ``workspace.branch``, and renaming it
    locally would orphan the PR by leaving its head on a branch that no
    longer receives pushes. The slug is still validated so callers see
    the same input errors as the rename path.
    """
    validate_branch_slug(new_slug)
    family = _branch_family(workspace.branch)
    if family is None:
        raise ValueError(f"refusing to rename non-farm branch {workspace.branch!r}")
    new_branch = f"{family}/{new_slug}"
    if new_branch == workspace.branch:
        return new_branch
    if pr_number is not None:
        log.warning(
            "rename_workspace_branch skipped: PR #%d already tracks %r; refusing to rename to %r",
            pr_number,
            workspace.branch,
            new_branch,
        )
        return workspace.branch
    _slot_git(["branch", "-m", workspace.branch, new_branch], workspace.repo_dir, slot_uid)
    _share_git_metadata_with_slots(workspace.repo_dir, slot_uid)
    workspace.branch = new_branch
    return new_branch


# ---------- GitTransport (transport abstraction over clone/fetch/push) ----------


class GitTransport(Protocol):
    """Pluggable remote-facing git operations.

    Two implementations ship in-tree:
    - `LocalGitTransport`: in-process git with PAT injected per invocation.
    - `skc_bot.proxy_client.ProxyGitTransport`: forwards over HMAC RPC.
    """

    def clone_pool(self, *, repo: str, clone_url: str, default_branch: str, target: Path) -> None:
        """Fresh clone into `target`. `target` must not exist (or be empty)."""
        ...

    def fetch_pool(self, *, repo: str, pool_dir: Path) -> None:
        """`git fetch --prune origin` against the shared pool clone."""
        ...

    def fetch_base_ref(self, *, repo: str, pool_dir: Path, ref: str) -> None:
        """Best-effort `git fetch origin <ref>` to ensure the base branch is local."""
        ...

    def push_branch(
        self,
        *,
        repo: str,
        workspace_key: str,
        repo_dir: Path,
        branch: str,
        expected_head: str,
        slot_uid: int | None = None,
    ) -> PushResult:
        """Push `branch` to origin. MUST refuse if HEAD has drifted from `expected_head`."""
        ...


class LocalGitTransport:
    """Default GitTransport: run git in-process with ephemeral PAT injection.

    `token` MAY be `None` for tests against a local bare repo (no auth) or in
    deploys where the orchestrator does not hold a PAT (but then the proxy
    transport should be used instead).
    """

    __slots__ = ("_token",)

    def __init__(self, token: str | None) -> None:
        self._token = token

    def _remote_url(self, repo: str) -> str | None:
        return github_remote_url(repo) if self._token else None

    def clone_pool(self, *, repo: str, clone_url: str, default_branch: str, target: Path) -> None:
        del repo  # unused; URL identifies the remote
        git_clone(target, clone_url=clone_url, default_branch=default_branch, token=self._token)

    def fetch_pool(self, *, repo: str, pool_dir: Path) -> None:
        git_fetch_prune(pool_dir, token=self._token, remote_url=self._remote_url(repo))

    def fetch_base_ref(self, *, repo: str, pool_dir: Path, ref: str) -> None:
        git_fetch_ref(pool_dir, ref, token=self._token, remote_url=self._remote_url(repo))

    def push_branch(
        self,
        *,
        repo: str,
        workspace_key: str,
        repo_dir: Path,
        branch: str,
        expected_head: str,
        slot_uid: int | None = None,
    ) -> PushResult:
        del workspace_key
        return git_push(
            repo_dir,
            branch=branch,
            expected_head=expected_head,
            token=self._token,
            remote_url=self._remote_url(repo),
            slot_uid=slot_uid,
        )


# ---------- low-level helpers retained for callers expecting old shape ----------


def _slot_git(
    args: list[str], cwd: Path, slot_uid: int | None, *, check: bool = True
) -> subprocess.CompletedProcess[str]:
    """Run git in a repository the agent can write, as the identity that owns the agent's files.

    Git runs programs that the repository's config and attributes name (hooks,
    filters, transports), so root must not run it there.
    """
    proc = _run_git(args, cwd=cwd, token=None, safe_directory=cwd, **_slot_subprocess_kwargs(slot_uid))
    return _check(proc, ["git", *args]) if check else proc


_SHARED_SKC_GID = 2000
_WORKSPACE_GITIGNORE = Path(__file__).with_name("workspace.gitignore")


def _slot_permissions_active(slot_uid: int | None) -> bool:
    return slot_uid is not None and platform.system() == "Linux" and os.geteuid() == 0


def _slot_pids(slot_uid: int, proc_root: Path = Path("/proc")) -> tuple[int, ...]:
    """Return non-zombie process ids owned by the slot UID.

    Debian's slim image does not include procps/pkill. Reading `/proc` keeps
    slot cleanup self-contained and avoids adding a runtime package only for
    this one operation.
    """
    try:
        entries = tuple(proc_root.iterdir())
    except OSError as exc:
        log.warning("failed to scan %s for slot user %s: %s", proc_root, slot_uid, exc)
        return ()

    pids: list[int] = []
    for entry in entries:
        if not entry.name.isdecimal():
            continue
        try:
            status = (entry / "status").read_text(encoding="utf-8")
        except OSError:
            # The process may have exited between `iterdir` and `read_text`.
            continue

        state = ""
        uids: tuple[int, ...] = ()
        for line in status.splitlines():
            if line.startswith("State:"):
                parts = line.split(maxsplit=1)
                state = parts[1] if len(parts) == 2 else ""
            elif line.startswith("Uid:"):
                try:
                    uids = tuple(int(part) for part in line.split()[1:5])
                except ValueError:
                    uids = ()

        if state.startswith("Z"):
            continue
        if slot_uid in uids:
            pids.append(int(entry.name))
    return tuple(pids)


def _reap_slot(slot_uid: int | None) -> None:
    """Kill any processes still running as a slot UID.

    Slot UIDs are reused. A previous task's straggler process must not survive
    long enough to observe or interfere with the next task assigned to that UID.
    """
    if not _slot_permissions_active(slot_uid):
        return
    assert slot_uid is not None
    for pid in _slot_pids(slot_uid):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            continue
        except OSError as exc:
            log.warning("failed to kill slot user %s process %s: %s", slot_uid, pid, exc)


def _prepare_slot_tmpdir(workspace: Workspace, slot_uid: int | None) -> Path:
    """Return the per-workspace tmpdir path, idempotently provisioning it.

    Ownership/mode is set by ``_chown_workspace`` as part of the workspace's
    single-ownership invariant; this helper only:

    - replaces any non-directory at ``.skc-tmp`` (symlink-protection: a user
      who plants a symlink there could redirect later writes outside the
      workspace regardless of who owns the destination), and
    - ``mkdir(mode=0o700, exist_ok=True)`` as a safety net for callers that
      run before ``ensure_workspace`` (e.g. unit tests with ``slot_uid=None``).
    """
    del slot_uid  # ownership is _chown_workspace's job; kept for call-site parity
    tmpdir = workspace.root / ".skc-tmp"
    try:
        st = tmpdir.lstat()
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISDIR(st.st_mode):
            tmpdir.unlink()
    tmpdir.mkdir(mode=0o700, parents=True, exist_ok=True)
    return tmpdir


def _slot_subprocess_kwargs(slot_uid: int | None) -> dict[str, Any]:
    """Return subprocess identity kwargs for commands that should run as a slot.

    `preexec_fn` is intentionally avoided: the worker runs tasks in threads,
    and `subprocess` warns that `preexec_fn` is unsafe in multithreaded
    parents. Python's native `user` / `group` / `extra_groups` parameters do
    the setuid/setgid work in the child safely.
    """
    if not _slot_permissions_active(slot_uid):
        return {}
    assert slot_uid is not None
    return {"user": slot_uid, "group": slot_uid, "extra_groups": [_SHARED_SKC_GID], "umask": 0o002}


def _prepare_slot_runtime_env(workspace: Workspace, slot_uid: int | None) -> dict[str, str]:
    """Compute the env overlay (TMPDIR + XDG_*) for slot-side subprocesses.

    Pure env helper: ownership of the workspace tree (including these XDG
    paths and the bun install cache) is the single responsibility of
    ``ensure_workspace``/``_chown_workspace``. The mkdir calls here exist
    only as a safety net for callers that bypass ``ensure_workspace`` (unit
    tests) or for the case where a runtime dir was deleted mid-process.

    Cargo/rustup/target caches live under ``/data/cache/*`` (container ENV)
    and are group-shared via ``skc``. Bun's install cache is explicitly
    workspace-private because bun chmod/chowns its cache root, which makes a
    cross-slot shared cache a permanent source of permission failures.
    """
    tmpdir = _prepare_slot_tmpdir(workspace, slot_uid)
    xdg_root = workspace.root / ".skc-xdg"
    xdg_data = xdg_root / "data"
    xdg_state = xdg_root / "state"
    xdg_cache = xdg_root / "cache"
    bun_cache = xdg_cache / "bun-install"

    for base in (xdg_data, xdg_state, xdg_cache):
        base.mkdir(parents=True, exist_ok=True)
        (base / "skc").mkdir(parents=True, exist_ok=True)
    bun_cache.mkdir(parents=True, exist_ok=True)

    return {
        "TMPDIR": str(tmpdir),
        "TMP": str(tmpdir),
        "TEMP": str(tmpdir),
        "XDG_DATA_HOME": str(xdg_data),
        "XDG_STATE_HOME": str(xdg_state),
        "XDG_CACHE_HOME": str(xdg_cache),
        "BUN_INSTALL_CACHE_DIR": str(bun_cache),
    }


def _provision_runtime_dirs(ws_root: Path) -> None:
    """Create the runtime dirs that ``_chown_workspace`` will hand to the slot.

    Runs immediately before ``_chown_workspace`` so the recursive chown sweep
    picks up ``.skc-tmp`` and the per-workspace XDG tree. Without this,
    ``_prepare_slot_runtime_env`` would create them later from the orchestrator
    process — leaving root-owned cache roots that bun/biome/cargo cannot
    chmod/utime, the original source of the recurring permission failures.

    Symlink-safe on ``.skc-tmp`` (replaces a planted non-directory in place).
    """
    tmpdir = ws_root / ".skc-tmp"
    try:
        st = tmpdir.lstat()
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISDIR(st.st_mode):
            tmpdir.unlink()
    tmpdir.mkdir(mode=0o700, parents=True, exist_ok=True)

    xdg_root = ws_root / ".skc-xdg"
    for sub in ("data", "state", "cache"):
        base = xdg_root / sub
        base.mkdir(parents=True, exist_ok=True)
        (base / "skc").mkdir(parents=True, exist_ok=True)
    (xdg_root / "cache" / "bun-install").mkdir(parents=True, exist_ok=True)


def _open_beneath(root: Path, *parts: str) -> int:
    """Open `root/<parts>` read-only, refusing a symlink in any of `parts`.

    The agent can replace every name below `root`. Root must therefore walk
    such a path by descriptor; `root` itself has to be out of the agent's reach.
    """
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    for part in parts:
        parent = fd
        try:
            fd = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        finally:
            os.close(parent)
    return fd


def write_workspace_file(workspace: Workspace, path: Path, text: str, *, slot_uid: int | None) -> None:
    """Create or replace a file in the agent's tree and hand it to the slot.

    The orchestrator is root: `path.write_text` would follow a symlink that the
    agent planted and overwrite any file in the container.
    """
    *parents, name = path.relative_to(workspace.root).parts
    dir_fd = _open_beneath(workspace.root, *parents)
    try:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(name, dir_fd=dir_fd)
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o660, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        if _slot_permissions_active(slot_uid):
            assert slot_uid is not None
            os.fchown(fd, slot_uid, slot_uid)
        handle.write(text)


def _grant_group_bits(fd: int, *, files_group_writable: bool) -> None:
    st = os.fstat(fd)
    if stat.S_ISDIR(st.st_mode):
        bits = stat.S_IRWXG | stat.S_ISGID
    elif stat.S_ISREG(st.st_mode):
        bits = stat.S_IRGRP | (stat.S_IWGRP if files_group_writable else 0)
    else:
        return
    os.fchown(fd, -1, _SHARED_SKC_GID)
    os.fchmod(fd, stat.S_IMODE(st.st_mode) | bits)


def _grant_file(name: str, dir_fd: int, *, files_group_writable: bool) -> None:
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return  # vanished, or a symlink
    try:
        _grant_group_bits(fd, files_group_writable=files_group_writable)
    finally:
        os.close(fd)


def _share_git_metadata_with_slots(repo_dir: Path, slot_uid: int | None) -> None:
    """Keep shared Git metadata writable by whichever slot gets the retry.

    The worktree checkout itself is slot-private, but `.git` in a Git worktree
    points back into the shared clone pool. A retry may run as a different
    `skc-N` user, so the pool-side worktree gitdir, refs, reflogs, and object
    directories must stay writable through the shared `skc` group.

    The pool is located from the directory layout, never from the worktree's
    `.git` file: root would otherwise open up whatever tree the agent names.
    """
    if not _slot_permissions_active(slot_uid):
        return
    ws_root = repo_dir.parent
    pool_name = ws_root.name.rpartition("__")[0]
    try:
        common_fd = _open_beneath(ws_root.parent, "_pool", pool_name, ".git")
    except OSError as exc:
        log.warning("cannot share git metadata of %s: %s", ws_root.name, exc)
        return
    try:
        _grant_group_bits(common_fd, files_group_writable=True)
        for top in ("objects", "refs", "logs", "worktrees", "info"):  # `git gc` rewrites info/refs
            writable = top != "objects"
            with contextlib.suppress(FileNotFoundError):
                for _root, _dirs, files, dir_fd in os.fwalk(top, dir_fd=common_fd):
                    _grant_group_bits(dir_fd, files_group_writable=writable)
                    for name in files:
                        _grant_file(name, dir_fd, files_group_writable=writable)
        for name in ("config", "packed-refs", "HEAD", "FETCH_HEAD", "ORIG_HEAD"):
            _grant_file(name, common_fd, files_group_writable=True)
    finally:
        os.close(common_fd)


def _chown_workspace(ws_root: Path, slot_uid: int | None) -> None:
    """Hand the workspace tree to the identity that will run repo-local git.

    With slot isolation enabled, that identity is ``slot_uid:slot_uid``.
    Without slots, the agent and host-side repo commands run as the
    orchestrator user itself. Existing workspaces may still be owned by an
    old slot UID from a prior deploy; normalizing them back to the current
    euid/egid keeps Git's ownership check satisfied without persistent
    ``safe.directory`` config.

    Single-ownership invariant: every file under ``ws_root`` ends up owned by
    the active runner with mode ``u=rwX,g=rwX,o=`` (``0770`` dirs / ``0660``
    files).

    The orchestrator (root) keeps read/write access via uid-0 bypass; any
    subprocess that touches paths the agent will revisit MUST either run as
    the same owner or call this helper before invoking Git/tools that enforce
    owner-sensitive state.
    """
    if platform.system() != "Linux":
        return
    if os.geteuid() != 0:
        return
    uid = slot_uid if slot_uid is not None else os.geteuid()
    gid = slot_uid if slot_uid is not None else os.getegid()
    subprocess.run(["chown", "-R", f"{uid}:{gid}", str(ws_root)], check=True)
    subprocess.run(["chmod", "-R", "u=rwX,g=rwX,o=", str(ws_root)], check=True)


# ---------- SandboxManager ----------


def _one_at_a_time(method: Callable[Concatenate[SandboxManager, P], R]) -> Callable[Concatenate[SandboxManager, P], R]:
    """Serialize workspace changes: callers run them in threads, and they share the pool's refs and config."""

    # ponytail: one lock for all repositories, a lock per pool if setups queue up behind each other
    @functools.wraps(method)
    def locked(self: SandboxManager, /, *args: P.args, **kwargs: P.kwargs) -> R:
        with self._lock:
            return method(self, *args, **kwargs)

    return locked


class SandboxManager:
    """Manages a shared clone pool and per-issue worktrees.

    Remote-facing git operations are delegated to a `GitTransport`; the rest
    (worktree add/remove, identity config, directory layout) is purely local.
    """

    def __init__(
        self,
        root: Path,
        *,
        transport: GitTransport | None = None,
        natives_cache: NativesCache | None = None,
    ) -> None:
        self.root = root
        self.pool = root / "_pool"
        self.transport: GitTransport = transport or LocalGitTransport(token=None)
        self.natives_cache = natives_cache
        self._lock = threading.Lock()
        root.mkdir(parents=True, exist_ok=True)
        self.pool.mkdir(parents=True, exist_ok=True)

    # ---- pool ----
    def pool_path(self, repo: str) -> Path:
        return self.pool / repo.replace("/", "__")

    def ensure_clone(self, *, repo: str, clone_url: str, default_branch: str, slot_uid: int | None = None) -> Path:
        """Idempotent shared clone for `repo`.

        `clone_url` MUST be a plain `https://github.com/<owner>/<repo>.git`
        (no embedded credentials). Auth is supplied per-call by the transport.
        """
        target = self.pool_path(repo)
        if (target / ".git").exists() or (target / "HEAD").exists():
            # Idempotent refresh. An older deploy may have baked a
            # credentialed `https://user:pass@github.com/...` into
            # `.git/config`; rewrite to the credential-free URL we now own
            # before fetching so the PAT never persists on disk.
            self._reset_origin_url(target, clone_url, slot_uid)
            self.transport.fetch_pool(repo=repo, pool_dir=target)
            return target
        target.mkdir(parents=True, exist_ok=True)
        self.transport.clone_pool(
            repo=repo,
            clone_url=clone_url,
            default_branch=default_branch,
            target=target,
        )
        return target

    @staticmethod
    def _reset_origin_url(repo_dir: Path, clone_url: str, slot_uid: int | None) -> None:
        """`git remote set-url origin <clone_url>` if origin exists and differs.

        Best-effort: silent no-op on failure (probe `get-url` first so we don't
        spam logs on first-time clones where origin isn't configured yet).
        """
        probe = _slot_git(["remote", "get-url", "origin"], repo_dir, slot_uid, check=False)
        if probe.returncode != 0:
            return
        if probe.stdout.strip() == clone_url:
            return
        _slot_git(["remote", "set-url", "origin", clone_url], repo_dir, slot_uid, check=False)

    # ---- per-issue workspace ----
    def workspace_root(self, repo: str, number: int) -> Path:
        return self.root / workspace_key(repo, number)

    @_one_at_a_time
    def ensure_workspace(
        self,
        *,
        repo: str,
        number: int,
        title: str,
        clone_url: str,
        default_branch: str,
        existing_branch: str | None = None,
        author_name: str,
        author_email: str,
        slot_uid: int | None = None,
    ) -> Workspace:
        """Create or resume a per-issue worktree."""
        pool = self.ensure_clone(repo=repo, clone_url=clone_url, default_branch=default_branch, slot_uid=slot_uid)
        ws_root = self.workspace_root(repo, number)
        repo_dir = ws_root / "repo"
        session_dir = ws_root / ".skc-session"
        context_dir = ws_root / "context"
        artifacts_dir = ws_root / "artifacts"
        for path in (ws_root, session_dir, context_dir, context_dir / "repro", artifacts_dir):
            path.mkdir(parents=True, exist_ok=True)

        branch = existing_branch or make_branch(
            issue_number=number,
            title=title,
            seed=f"{repo}#{number}",
        )

        repo_exists = (repo_dir / ".git").exists()
        if not repo_exists:
            # Make sure the requested start point exists locally (best-effort).
            # For follow-ups on an existing PR, `existing_branch` is the remote
            # head branch we need to amend; starting from default would silently
            # lose the PR's current commits if the local pool branch is absent.
            self.transport.fetch_base_ref(repo=repo, pool_dir=pool, ref=existing_branch or default_branch)
        # Refresh pool-side group bits, then hand the tree to the current slot
        # before any git command runs: git acts as the slot from here on.
        _share_git_metadata_with_slots(repo_dir, slot_uid)
        _provision_runtime_dirs(ws_root)
        _chown_workspace(ws_root, slot_uid)
        if not repo_exists:
            check = _slot_git(["rev-parse", "--verify", f"refs/heads/{branch}"], pool, slot_uid, check=False)
            if check.returncode == 0:
                _slot_git(["worktree", "add", "--", str(repo_dir), branch], pool, slot_uid)
            else:
                start_point = f"origin/{default_branch}"
                if existing_branch:
                    remote = _slot_git(
                        ["rev-parse", "--verify", f"refs/remotes/origin/{existing_branch}"], pool, slot_uid, check=False
                    )
                    if remote.returncode == 0:
                        start_point = f"origin/{existing_branch}"
                _slot_git(["worktree", "add", "-b", branch, str(repo_dir), start_point], pool, slot_uid)
            _chown_workspace(ws_root, slot_uid)
        else:
            current = _slot_git(["symbolic-ref", "--quiet", "--short", "HEAD"], repo_dir, slot_uid, check=False)
            if current.returncode == 0 and current.stdout.strip():
                checked_out = current.stdout.strip()
                # Follow a rename whose new name was not recorded, and nothing else. The
                # agent can check out any branch, and the push tool publishes this one.
                if checked_out != branch:
                    family = _branch_family(branch)
                    renamed = family is not None and _branch_family(checked_out) == family
                    log.warning(
                        "workspace branch %r differs from checked-out branch %r; using %s",
                        branch,
                        checked_out,
                        "checkout" if renamed else "workspace branch",
                    )
                    if renamed:
                        branch = checked_out
        # Identity is set on the worktree's shared config; idempotent.
        _slot_git(["config", "user.email", author_email], repo_dir, slot_uid)
        _slot_git(["config", "user.name", author_name], repo_dir, slot_uid)
        _slot_git(["config", "core.excludesFile", str(_WORKSPACE_GITIGNORE)], repo_dir, slot_uid)
        _share_git_metadata_with_slots(repo_dir, slot_uid)
        workspace = Workspace(
            root=ws_root,
            repo_dir=repo_dir,
            session_dir=session_dir,
            context_dir=context_dir,
            artifacts_dir=artifacts_dir,
            branch=branch,
            repo_full_name=repo,
            issue_number=number,
        )
        # Best-effort: hardlink pre-built natives in if we've cached this
        # source state before. Runs AFTER the slot chown so the cache inode
        # keeps its `root:skc` ownership (the slot reads through group `skc`);
        # write-temp + rename in the napi build replaces with a new inode if
        # the agent rebuilds, so the cached file is never mutated.
        self._populate_natives_cache(workspace, slot_uid=slot_uid)
        return workspace

    def _populate_natives_cache(self, workspace: Workspace, *, slot_uid: int | None = None) -> None:
        """Try to hardlink cached skc-natives artifacts into the worktree.

        Best-effort: any failure (no cache configured, non-git worktree,
        cache miss, link error) is logged at debug and swallowed. The agent
        falls back to a fresh napi build, exactly as it would without the
        cache.

        Post-populate, the populated `packages/natives/native/` directory
        and the COPIED companion files are chowned to the slot so the slot
        can rebuild via temp + rename in that directory. The hardlinked
        `.node` files are LEFT at `root:skc` ownership — chowning them
        would chown the cache file too (shared inode), breaking the
        cross-slot sharing model. The slot reads them via group `skc`.
        """
        cache = self.natives_cache
        if cache is None:
            return
        native_dir = workspace.repo_dir / "packages" / "natives" / "native"
        # NOTE: we deliberately do NOT require `native_dir.exists()` here. On
        # a cache miss `populate_workspace` returns None without creating any
        # directory; on a hit it mkdirs and copies in. That's the right
        # behavior — a hit by definition implies this repo's source state
        # produces natives, so creating the dir is correct.
        try:
            # Root writes to and chowns this directory; the agent owns every
            # component of the path and could have swapped one for a symlink.
            if native_dir.resolve() != workspace.root.resolve() / native_dir.relative_to(workspace.root):
                raise RuntimeError(f"{native_dir} is reached through a symlink")
            key = natives_compute_key(workspace.repo_dir, slot_uid=slot_uid)
        except (subprocess.CalledProcessError, RuntimeError, OSError) as exc:
            log.debug(
                "natives_cache key compute failed",
                extra={"workspace": workspace.workspace_key, "err": redact_credentials(str(exc))},
            )
            return
        try:
            hit = cache.populate_workspace(workspace.repo_full_name, key, native_dir)
        except OSError as exc:
            log.warning(
                "natives_cache populate failed",
                extra={"workspace": workspace.workspace_key, "key": key, "err": str(exc)},
            )
            return
        if hit is not None and _slot_permissions_active(slot_uid):
            assert slot_uid is not None
            self._chown_natives_for_slot(native_dir, hit, slot_uid=slot_uid)
        log.info(
            "natives_cache",
            extra={
                "action": "hit" if hit is not None else "miss",
                "workspace": workspace.workspace_key,
                "repo": workspace.repo_full_name,
                "key": key,
                "files": [str(p.name) for p in hit.files] if hit is not None else [],
            },
        )

    @staticmethod
    def _chown_natives_for_slot(native_dir: Path, hit: CacheHit, *, slot_uid: int) -> None:
        """Hand the populated native dir to the slot WITHOUT touching the
        hardlinked `.node` inodes (those are shared with the cache).

        Files whose names match a cached `.node` are skipped — they are
        hardlinks back into the root:skc cache and the slot reads them via
        group `skc`. Everything else (the directory itself, copied
        companions) is chowned to the slot so the slot can rebuild via
        temp + rename.
        """
        try:
            os.chown(native_dir, slot_uid, slot_uid)
        except OSError as exc:
            log.warning("natives_cache chown dir failed", extra={"err": str(exc)})
            return
        node_basenames = {p.name for p in hit.files if p.name.endswith(".node")}
        for child in native_dir.iterdir():
            if child.name in node_basenames:
                continue  # hardlink to cache — must not chown
            try:
                os.chown(child, slot_uid, slot_uid, follow_symlinks=False)
            except OSError as exc:
                log.warning(
                    "natives_cache chown companion failed",
                    extra={"file": str(child), "err": str(exc)},
                )

    @_one_at_a_time
    def remove_workspace(self, *, repo: str, number: int) -> None:
        ws_root = self.workspace_root(repo, number)
        repo_dir = ws_root / "repo"
        if repo_dir.exists():
            pool = self.pool_path(repo)
            # As root, because the tree may belong to any slot. Forced removal
            # reads neither the index nor objects, so no configured program runs.
            _run_git(["worktree", "remove", "--force", str(repo_dir)], cwd=pool, token=None)
            if repo_dir.exists():
                shutil.rmtree(repo_dir, ignore_errors=True)
        if ws_root.exists():
            shutil.rmtree(ws_root, ignore_errors=True)


__all__ = [
    "GitCommandError",
    "GitTransport",
    "LocalGitTransport",
    "SandboxManager",
    "Workspace",
    "make_branch",
    "rename_workspace_branch",
    "validate_branch_slug",
    "redact_credentials",
    "workspace_key",
]
