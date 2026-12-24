"""Per-task `skc` driver.

The orchestrator calls `run_task(...)` from within an asyncio loop. The
function drives `AgentClient` on a worker thread and returns when the agent has
finished the kickoff/follow-up prompt and any reminders.

Host tools call back into the orchestrator's GitHub client and DB. `AgentClient`
serves them on threads of its own, where they block until coroutines scheduled
onto the parent loop complete (`asyncio.run_coroutine_threadsafe`).
"""

from __future__ import annotations

import asyncio
import logging
import os
import shutil
import tempfile
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from skc_bot import host_tools, persona, pragmas
from skc_bot.agent_client import AgentClient, AgentError
from skc_bot.cancellation import register_cancel_hook, unregister_cancel_hook
from skc_bot.config import SECRET_ENV_KEYS, Settings, child_environ
from skc_bot.db import Database, issue_key
from skc_bot.git_ops import DirtyState, inspect_dirty_state
from skc_bot.github_backend import GitHubBackend
from skc_bot.github_client import CommentInfo, IssueInfo, RepoInfo
from skc_bot.host_tools import AbortController, ToolBindings, _git_identity_env
from skc_bot.natives_cache import NativesCache
from skc_bot.natives_cache import compute_key as natives_compute_key
from skc_bot.sandbox import (
    GitTransport,
    Workspace,
    _prepare_slot_runtime_env,
    _safe_directory_env,
    _slot_subprocess_kwargs,
)

log = logging.getLogger(__name__)


@dataclass(slots=True)
class TaskInputs:
    """Common context shared by every task type."""

    settings: Settings
    db: Database
    github: GitHubBackend
    git_transport: GitTransport
    repo: RepoInfo
    issue: IssueInfo
    workspace: Workspace
    delivery_id: str
    attempts: int = 0
    slot_uid: int | None = None
    natives_cache: NativesCache | None = None


@dataclass(slots=True, frozen=True)
class ThreadMessage:
    """One entry in the conversation a directive carries to the agent."""

    kind: str  # issue_body | pr_body | comment | review_comment | review
    author: str
    body: str
    created_at: str
    path: str | None = None  # review_comment only
    line: int | None = None  # review_comment only
    state: str | None = None  # review only (APPROVED / CHANGES_REQUESTED / COMMENTED)


@dataclass(slots=True, frozen=True)
class DirectiveInfo:
    """A maintainer's `@bot` mention captured as an authoritative instruction.

    `thread` is the full conversation context (issue/PR body + every prior
    comment + every review) up to the moment the directive fired.
    """

    body: str
    author: str
    thread: tuple[ThreadMessage, ...] = ()
    pragmas: tuple[tuple[str, str], ...] = ()


def _resolve_pragma_overrides(
    directive: DirectiveInfo | None,
    settings: Settings,
) -> tuple[str | None, pragmas.ThinkingLevel | None]:
    """Return `(model_override, thinking_override)` for the current directive.

    `None` for either means "no override, use the settings default". Aliases
    that don't match anything in the pool / level set are dropped (caller logs
    the discard at the callsite that has access to issue_key).
    """
    if directive is None or not directive.pragmas:
        return None, None
    model_value = pragmas.pragma_value(directive.pragmas, "model")
    thinking_value = pragmas.pragma_value(directive.pragmas, "thinking")
    model_override = pragmas.resolve_model_alias(model_value, settings.model_pool) if model_value else None
    thinking_override = pragmas.resolve_thinking_level(thinking_value) if thinking_value else None
    return model_override, thinking_override


_AGENT_HOME = Path("/srv/agent-home")
_AGENT_HOME_STAGE = Path("/srv/agent-home-stage")
_AGENT_CONFIG = Path(".skc/agent/config.yml")
_STAGE_LOCK = threading.Lock()


def _remove(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


@contextmanager
def _replacing(path: Path) -> Iterator[Path]:
    """Yield a temporary file to fill, then put it at `path` in one step, already readable for every agent."""
    fd, name = tempfile.mkstemp(prefix=".", dir=path.parent)
    os.close(fd)
    tmp = Path(name)
    try:
        yield tmp
        tmp.chmod(0o644)
        if os.geteuid() == 0:
            os.chown(tmp, 0, 0)
        if path.is_dir():
            _remove(path)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _stage_path(src: Path, dst: Path) -> None:
    """Make `dst` a copy of `src`. What is in both is there at every moment, either the old file or the new one."""
    try:
        if not src.is_dir():
            with _replacing(dst) as tmp:
                shutil.copy2(src, tmp)
            return
        if dst.is_symlink() or not dst.is_dir():
            dst.unlink(missing_ok=True)
            dst.mkdir(parents=True)
        for path in src.iterdir():
            _stage_path(path, dst / path.name)
        for path in dst.iterdir():
            # A config that is no longer staged stays until `_stage_agent_home` replaces it with the default.
            if not (src / path.name).exists() and path != _AGENT_HOME / _AGENT_CONFIG:
                _remove(path)
    except OSError as exc:
        log.warning("Failed to stage agent home path %s: %s", src, exc)


def _stage_agent_home() -> None:
    """Copy the staged agent config into the runtime HOME, where agents of other tasks may be reading it.

    Every task does this, because the stage is mounted from the host and the operator can edit it at any time.
    """
    if not _AGENT_HOME_STAGE.exists():
        return

    with _STAGE_LOCK:
        for rel in (Path(".agent"), Path(".skc/agent")):
            if (_AGENT_HOME_STAGE / rel).exists():
                _stage_path(_AGENT_HOME_STAGE / rel, _AGENT_HOME / rel)

        if not _AGENT_HOME.exists():
            return

        # By default `skc` puts MCP tools behind `mcp_search` and `mcp_execute`, which stop a call after
        # 10 minutes. The prompts name the bot's tools directly, and a push may take longer.
        config = _AGENT_HOME / _AGENT_CONFIG
        staged = _AGENT_HOME_STAGE / _AGENT_CONFIG
        if not config.exists() or (staged.parent.exists() and not staged.exists()):
            config.parent.mkdir(parents=True, exist_ok=True)
            with _replacing(config) as tmp:
                tmp.write_text("mcp:\n  codeMode: false\n", encoding="utf-8")

        _normalize_agent_home()


def _normalize_agent_home() -> None:
    chown_to_root = os.geteuid() == 0
    for root, dirs, files in os.walk(_AGENT_HOME):
        root_path = Path(root)
        try:
            root_path.chmod(0o755)
            if chown_to_root:
                os.chown(root_path, 0, 0)
        except OSError as exc:
            log.warning("Failed to normalize agent home directory %s: %s", root_path, exc)

        for name in dirs:
            path = root_path / name
            try:
                path.chmod(0o755)
                if chown_to_root:
                    os.chown(path, 0, 0)
            except OSError as exc:
                log.warning("Failed to normalize agent home directory %s: %s", path, exc)

        for name in files:
            path = root_path / name
            try:
                path.chmod(0o644)
                if chown_to_root:
                    os.chown(path, 0, 0)
            except OSError as exc:
                log.warning("Failed to normalize agent home file %s: %s", path, exc)


def _build_extra_env(settings: Settings) -> dict[str, str]:
    """Build the env overlay passed to the skc subprocess.

    `AgentClient` merges this dict on top of `os.environ`, so overlaying empty
    strings for the sensitive keys is what actually masks them in the
    child — `del` on the parent's env would not help us here. Without it an
    agent with the `bash` tool could `printenv` them.
    """
    del settings  # kept for future hooks (model-specific env, etc.)
    _stage_agent_home()
    env = dict.fromkeys({*SECRET_ENV_KEYS, *(os.environ.keys() - child_environ().keys())}, "")
    if _AGENT_HOME.is_dir():
        env["HOME"] = str(_AGENT_HOME)
    return env


_TERMINAL_TRIAGE_TOOLS: frozenset[str] = frozenset({"gh_open_pr", "mark_unable_to_reproduce", "abort_task"})
_PR_REQUIRING_CLASSIFICATIONS: frozenset[str] = frozenset({"bug", "documentation"})


def _needs_completion_reminder(
    *,
    task_kind: str,
    inputs: TaskInputs,
    bindings: ToolBindings,
    tools_called: set[str],
) -> bool:
    """True iff a `triage_issue` turn ended before reaching a terminal tool.

    Only enforced for `bug` / `documentation` classifications — `question`,
    `enhancement`, `proposal`, `invalid`, `duplicate` terminate on a single
    `gh_post_comment` which we can't reliably distinguish from a preamble.
    """
    if task_kind != "triage_issue":
        return False
    if bindings.abort is not None and bindings.abort.triggered:
        return False
    row = inputs.db.get_issue(bindings.issue_key)
    if row is None or row.classification not in _PR_REQUIRING_CLASSIFICATIONS:
        return False
    return not (tools_called & _TERMINAL_TRIAGE_TOOLS)


def _probe_workspace_dirty(workspace: Workspace, slot_uid: int | None) -> DirtyState:
    """Return the workspace's dirty state, swallowing inspection errors.

    `inspect_dirty_state` already swallows individual git failures, but the
    function itself can still raise if e.g. the workspace was wiped between
    `_drive_turn` and the post-turn check. The reminder loop treats any
    exception as "clean enough" so a corrupted workspace doesn't pin the
    agent in a reminder loop.
    """
    try:
        return inspect_dirty_state(
            workspace.repo_dir,
            slot_uid=slot_uid,
            safe_directory=workspace.repo_dir,
        )
    except Exception as exc:  # noqa: BLE001 — best-effort post-turn probe
        log.debug("workspace dirty probe failed", extra={"error": str(exc)})
        return DirtyState(uncommitted=0, unpushed=0, summary="")


def _drive_turn(
    client: AgentClient,
    initial_prompt: str,
    *,
    task_kind: str,
    inputs: TaskInputs,
    bindings: ToolBindings,
    tools_called: set[str],
) -> str | None:
    """Run the initial prompt and, if the agent stopped early, send reminders.

    Returns the agent's last answer, or `None` when it intentionally pulled the
    plug via `abort_task`.
    """
    settings = inputs.settings
    max_reminders = settings.task_completion_max_reminders

    def _run(prompt: str) -> str | None:
        try:
            return client.run(prompt, timeout=settings.task_timeout_seconds)
        except AgentError:
            # Did the agent intentionally pull the plug via `abort_task`?
            # If so, swallow — the abort path is a clean exit, not a
            # failure that should surface in the dashboard or trigger
            # a comment to the reporter. Anything else propagates.
            if bindings.abort is not None and bindings.abort.triggered:
                log.info(
                    "agent_aborted_by_tool",
                    extra={"issue": bindings.issue_key, "task": task_kind, "reason": bindings.abort.reason},
                )
                return None
            raise

    answer = _run(initial_prompt)
    if answer is None:
        return None

    reminders_used = 0
    while reminders_used < max_reminders:
        needs_completion = _needs_completion_reminder(
            task_kind=task_kind, inputs=inputs, bindings=bindings, tools_called=tools_called
        )
        dirty: DirtyState | None = None
        if not needs_completion:
            dirty = _probe_workspace_dirty(inputs.workspace, inputs.slot_uid)
            if not dirty.is_dirty:
                break
        reminders_used += 1
        if needs_completion:
            log.warning(
                "agent_completion_reminder",
                extra={
                    "issue": bindings.issue_key,
                    "task": task_kind,
                    "attempt": reminders_used,
                    "max": max_reminders,
                },
            )
            reminder = persona.completion_reminder(repo=inputs.repo, issue=inputs.issue, workspace=inputs.workspace)
        else:
            assert dirty is not None
            log.warning(
                "agent_dirty_state_reminder",
                extra={
                    "issue": bindings.issue_key,
                    "task": task_kind,
                    "attempt": reminders_used,
                    "max": max_reminders,
                    "uncommitted": dirty.uncommitted,
                    "unpushed": dirty.unpushed,
                },
            )
            reminder = persona.dirty_state_reminder(
                repo=inputs.repo,
                issue=inputs.issue,
                workspace=inputs.workspace,
                dirty=dirty,
            )
        answer = _run(reminder)
        if answer is None:
            return None

    if reminders_used and _needs_completion_reminder(
        task_kind=task_kind, inputs=inputs, bindings=bindings, tools_called=tools_called
    ):
        log.warning(
            "agent_completion_unfinished",
            extra={
                "issue": bindings.issue_key,
                "task": task_kind,
                "reminders": reminders_used,
                "tools_called": sorted(tools_called),
            },
        )
    if reminders_used:
        final_dirty = _probe_workspace_dirty(inputs.workspace, inputs.slot_uid)
        if final_dirty.is_dirty:
            log.warning(
                "agent_dirty_state_unfinished",
                extra={
                    "issue": bindings.issue_key,
                    "task": task_kind,
                    "reminders": reminders_used,
                    "uncommitted": final_dirty.uncommitted,
                    "unpushed": final_dirty.unpushed,
                },
            )
    return answer


def _has_prior_session(session_dir: Path) -> bool:
    """Return True iff `session_dir` already contains an skc JSONL transcript.

    pi's `coding-agent` writes one `*.jsonl` per session into `--session-dir`.
    The presence of any such file is the signal that `--continue` will pick
    up the most recent transcript (`SessionManager.continueRecent`) rather
    than starting fresh.
    """
    try:
        return any(session_dir.glob("*.jsonl"))
    except OSError:
        return False


def _build_prompt(
    task_kind: str,
    inputs: TaskInputs,
    *,
    comment: CommentInfo | None,
    pr_number: int | None,
    review_payload: dict[str, Any] | None,
    directive: DirectiveInfo | None = None,
    thread: tuple[ThreadMessage, ...] = (),
    resuming: bool = False,
) -> str:
    if task_kind == "triage_issue":
        if resuming:
            return persona.resume_triage(repo=inputs.repo, issue=inputs.issue, workspace=inputs.workspace)
        if directive is not None:
            return persona.kickoff_directive(
                repo=inputs.repo,
                issue=inputs.issue,
                workspace=inputs.workspace,
                directive=directive,
            )
        return persona.kickoff(repo=inputs.repo, issue=inputs.issue, workspace=inputs.workspace)
    if task_kind == "handle_comment":
        assert comment is not None
        issue_row = inputs.db.get_issue(issue_key(inputs.repo.full_name, inputs.issue.number))
        if issue_row is None:
            pr_status = "no PR opened yet"
        elif issue_row.pr_number is None:
            pr_status = "no PR opened yet"
        elif issue_row.state == "merged":
            pr_status = f"PR #{issue_row.pr_number} was merged"
        elif issue_row.state in ("closed", "abandoned"):
            pr_status = f"PR #{issue_row.pr_number} was closed without merge"
        else:
            pr_status = f"PR #{issue_row.pr_number} is open"
        if directive is not None:
            return persona.directive(
                repo=inputs.repo,
                issue=inputs.issue,
                workspace=inputs.workspace,
                comment=comment,
                directive=directive,
                pr_status=pr_status,
                pr_number=pr_number,
            )
        return persona.followup_comment(
            repo=inputs.repo,
            issue=inputs.issue,
            workspace=inputs.workspace,
            comment=comment,
            pr_status=pr_status,
            pr_number=pr_number,
            thread=thread,
        )
    if task_kind == "handle_review":
        assert review_payload is not None
        path = str(review_payload.get("path") or "")
        start = review_payload.get("start_line") or review_payload.get("line")
        end = review_payload.get("line") or review_payload.get("original_line")
        if isinstance(start, int) and isinstance(end, int) and start != end:
            line_range = f":L{start}-L{end}"
        elif isinstance(end, int):
            line_range = f":L{end}"
        else:
            line_range = ""
        body = str(review_payload.get("body") or "")
        author = str(review_payload.get("author") or "")
        return persona.followup_review(
            repo=inputs.repo,
            workspace=inputs.workspace,
            pr_number=int(pr_number or 0),
            comment_author=author,
            comment_body=body,
            comment_path=path,
            comment_line_range=line_range,
        )
    raise ValueError(f"unknown task kind: {task_kind!r}")


def _todo_list(phases: list[dict[str, Any]]) -> str:
    lines = ["", "", "# Todo list"]
    for phase in phases:
        lines += ["", f"## {phase['name']}", *(f"- [ ] {task}" for task in phase["tasks"])]
    return "\n".join(lines) + "\n"


def _run_agent_blocking(
    inputs: TaskInputs,
    *,
    task_kind: str,
    prompt: str,
    loop: asyncio.AbstractEventLoop,
    bindings: ToolBindings,
    directive: DirectiveInfo | None = None,
) -> str | None:
    """Run one task synchronously. Returns final assistant text (or None)."""
    settings = inputs.settings

    tools_called: set[str] = set()

    def _on_tool_end(tool_name: str, ok: bool) -> None:
        if ok:
            tools_called.add(tool_name)
        log.info("tool_end", extra={"issue": bindings.issue_key, "tool": tool_name, "ok": ok})

    agent_env = _build_extra_env(settings)
    agent_env.update(_prepare_slot_runtime_env(inputs.workspace, inputs.slot_uid))
    agent_env.update(_safe_directory_env(bindings.workspace.repo_dir))
    agent_env.update(_git_identity_env(inputs.settings.resolved_author_name, inputs.settings.git_author_email))
    resuming = _has_prior_session(bindings.workspace.session_dir)
    log.info(
        "agent_resume",
        extra={
            "issue": bindings.issue_key,
            "task": task_kind,
            "resuming": resuming,
            "session_dir": str(bindings.workspace.session_dir),
            "attempts": inputs.attempts,
        },
    )
    model_override, thinking_override = _resolve_pragma_overrides(directive, settings)
    chosen_model = model_override or settings.pick_model()
    chosen_thinking = thinking_override or settings.thinking_level
    log.info(
        "agent_model_pick",
        extra={
            "issue": bindings.issue_key,
            "model": chosen_model,
            "pool": list(settings.model_pool),
            "thinking": chosen_thinking,
            "pragma_model": model_override,
            "pragma_thinking": thinking_override,
        },
    )
    inputs.db.set_event_model(inputs.delivery_id, chosen_model)

    # A resumed triage already has its list in the transcript, with the progress made so far.
    if not (task_kind == "triage_issue" and resuming) and (phases := persona.seed_phases(task_kind)):
        prompt += _todo_list(phases)

    with AgentClient(
        executable=settings.skc_command,
        cwd=bindings.workspace.repo_dir,
        session_dir=bindings.workspace.session_dir,
        env=agent_env,
        model=chosen_model,
        provider=settings.provider,
        thinking=chosen_thinking if chosen_thinking != "off" else None,
        append_system_prompt=persona.system_append(repo=inputs.repo, issue=inputs.issue, workspace=inputs.workspace),
        tools=host_tools.build(bindings),
        on_tool_end=_on_tool_end,
        # A tool may run the repository's own checks, so only the task's limit applies.
        tool_timeout=settings.task_timeout_seconds,
        resume=resuming,
        process_kwargs=_slot_subprocess_kwargs(inputs.slot_uid),
    ) as client:
        # From this point the API can stop `skc` out from under us, which makes
        # `client.run` raise an `AgentError` we'll let propagate.
        if bindings.abort is not None:
            bindings.abort.stop = client.stop
        register_cancel_hook(client.stop)
        try:
            log.info(
                "agent_start",
                extra={"issue": bindings.issue_key, "task": task_kind, "branch": bindings.workspace.branch},
            )
            hard_timeout_seconds = settings.task_timeout_seconds + settings.task_timeout_hard_grace_seconds
            hard_timeout_fired = threading.Event()

            def _hard_stop() -> None:
                hard_timeout_fired.set()
                log.warning(
                    "agent_hard_timeout",
                    extra={"issue": bindings.issue_key, "task": task_kind, "timeout": hard_timeout_seconds},
                )
                try:
                    client.stop()
                except Exception:
                    log.exception(
                        "agent hard timeout stop failed", extra={"issue": bindings.issue_key, "task": task_kind}
                    )

            hard_timer = threading.Timer(hard_timeout_seconds, _hard_stop)
            hard_timer.daemon = True
            hard_timer.start()
            try:
                answer = _drive_turn(
                    client,
                    prompt,
                    task_kind=task_kind,
                    inputs=inputs,
                    bindings=bindings,
                    tools_called=tools_called,
                )
            except AgentError as exc:
                if hard_timeout_fired.is_set():
                    raise TimeoutError("skc task exceeded hard timeout") from exc
                raise
            finally:
                hard_timer.cancel()
            if answer is None:
                return None
            log.info("agent_done", extra={"issue": bindings.issue_key, "task": task_kind})
            return answer
        finally:
            unregister_cancel_hook()


async def run_task(
    *,
    task_kind: str,
    inputs: TaskInputs,
    comment: CommentInfo | None = None,
    pr_number: int | None = None,
    review_payload: dict[str, Any] | None = None,
    directive: DirectiveInfo | None = None,
    thread: tuple[ThreadMessage, ...] = (),
) -> str | None:
    """Async wrapper that runs the synchronous driver on a worker thread."""
    loop = asyncio.get_running_loop()
    bindings = ToolBindings(
        db=inputs.db,
        github=inputs.github,
        git_transport=inputs.git_transport,
        repo=inputs.repo,
        issue=inputs.issue,
        workspace=inputs.workspace,
        loop=loop,
        settings=inputs.settings,
        author_name=inputs.settings.resolved_author_name,
        author_email=inputs.settings.git_author_email,
        inbound_thread_number=pr_number,
        inbound_is_pr=pr_number is not None,
        slot_uid=inputs.slot_uid,
        abort=AbortController(),
    )
    resuming = _has_prior_session(inputs.workspace.session_dir)
    prompt = _build_prompt(
        task_kind,
        inputs,
        comment=comment,
        pr_number=pr_number,
        review_payload=review_payload,
        directive=directive,
        thread=thread,
        resuming=resuming,
    )
    try:
        result = await asyncio.to_thread(
            _run_agent_blocking,
            inputs,
            task_kind=task_kind,
            prompt=prompt,
            loop=loop,
            bindings=bindings,
            directive=directive,
        )
    except BaseException:
        # Failed/aborted task: NEVER capture, the artifacts may be inconsistent
        # with the source state and would poison the cache.
        raise
    else:
        await asyncio.to_thread(_capture_natives_cache, inputs)
        return result


def _capture_natives_cache(inputs: TaskInputs) -> None:
    """Best-effort: store the workspace's fresh natives under its current key.

    Runs after a successful task on a worker thread. ANY failure is logged
    and swallowed — cache errors NEVER fail a task.
    """
    cache = inputs.natives_cache
    if cache is None:
        return
    workspace = inputs.workspace
    native_dir = workspace.repo_dir / "packages" / "natives" / "native"
    if not native_dir.exists():
        return
    try:
        key = natives_compute_key(workspace.repo_dir, slot_uid=inputs.slot_uid)
    except Exception as exc:
        log.debug(
            "natives_cache capture key compute failed",
            extra={"workspace": workspace.workspace_key, "err": str(exc)},
        )
        return
    try:
        stored = cache.capture(
            workspace.repo_full_name,
            key,
            native_dir,
            source_workspace=workspace.workspace_key,
        )
    except Exception as exc:
        log.warning(
            "natives_cache capture failed",
            extra={"workspace": workspace.workspace_key, "key": key, "err": str(exc)},
        )
        return
    log.info(
        "natives_cache",
        extra={
            "action": "stored" if stored is not None else "skip",
            "workspace": workspace.workspace_key,
            "repo": workspace.repo_full_name,
            "key": key,
            "cache_dir": str(stored) if stored else None,
        },
    )


__all__ = ["DirectiveInfo", "TaskInputs", "ThreadMessage", "run_task"]
