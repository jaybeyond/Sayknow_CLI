"""Resume-aware behavior of `worker._run_agent_blocking`.

These tests swap `skc_bot.worker.AgentClient` for a recording fake so we can
observe the `resume` and todo-list decisions the driver takes based on whether
the workspace's skc session directory already holds a JSONL transcript.
"""

from __future__ import annotations

import asyncio
import shutil
import stat
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from skc_bot import worker
from skc_bot.agent_client import AgentError
from skc_bot.config import Settings
from skc_bot.git_ops import DirtyState


class _FakeAgentClient:
    instances: list[_FakeAgentClient] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.stop_calls = 0
        self.prompts: list[str] = []
        _FakeAgentClient.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def stop(self) -> None:
        self.stop_calls += 1

    def run(self, prompt, *, timeout):
        self.prompts.append(prompt)
        hook = getattr(self, "on_prompt", None)
        if hook is not None:
            hook(prompt)
        if self.stop_calls:
            raise AgentError("skc was stopped")
        return "ok"


_SEEDED_PHASES = [{"name": "Reproduce", "tasks": ["do it"]}]
_TODO_LIST = "\n\n# Todo list\n\n## Reproduce\n- [ ] do it\n"


def _make_inputs(
    tmp_path: Path, settings: Settings, *, session_has_jsonl: bool, slot_uid: int | None = None
) -> tuple[worker.TaskInputs, SimpleNamespace]:
    root = tmp_path / "workspace"
    root.mkdir()
    session_dir = root / "session"
    session_dir.mkdir()
    if session_has_jsonl:
        (session_dir / "foo.jsonl").write_text("{}\n", encoding="utf-8")
    repo_dir = root / "repo"
    repo_dir.mkdir()

    workspace = SimpleNamespace(
        root=root,
        session_dir=session_dir,
        repo_dir=repo_dir,
        branch="skc-bot/issue-1",
    )
    repo = SimpleNamespace(full_name="acme/widgets", owner="acme", name="widgets")
    issue = SimpleNamespace(repo="acme/widgets", number=1, title="bug")

    db = SimpleNamespace(set_event_model=lambda _did, _model: None, get_issue=lambda _key: None)
    github = SimpleNamespace()

    inputs = worker.TaskInputs(
        settings=settings,
        db=db,  # type: ignore[arg-type]
        github=github,  # type: ignore[arg-type]
        git_transport=SimpleNamespace(),  # type: ignore[arg-type]
        repo=repo,  # type: ignore[arg-type]
        issue=issue,  # type: ignore[arg-type]
        workspace=workspace,  # type: ignore[arg-type]
        delivery_id="d-test",
        attempts=0,
        slot_uid=slot_uid,
    )
    bindings = SimpleNamespace(
        workspace=workspace,
        repo=repo,
        issue=issue,
        issue_key=f"{repo.full_name}#{issue.number}",
        abort=None,
    )
    return inputs, bindings


@pytest.fixture(autouse=True)
def _reset_fake() -> None:
    _FakeAgentClient.instances.clear()


@pytest.fixture(autouse=True)
def _patch_worker(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr("skc_bot.worker.AgentClient", _FakeAgentClient)
    monkeypatch.setattr("skc_bot.worker._AGENT_HOME_STAGE", tmp_path / "missing-agent-home-stage")
    monkeypatch.setattr("skc_bot.worker.host_tools.build", lambda _b: ())
    monkeypatch.setattr(
        "skc_bot.worker.persona.system_append",
        lambda *, repo, issue, workspace: "SYS",
    )
    monkeypatch.setattr(
        "skc_bot.worker.persona.seed_phases",
        lambda _kind: [dict(p) for p in _SEEDED_PHASES],
    )


@pytest.mark.asyncio
async def test_run_agent_passes_continue_when_session_jsonl_present(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeAgentClient.instances[0].kwargs["resume"] is True


@pytest.mark.asyncio
async def test_run_agent_omits_continue_when_session_empty(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    agent_home = tmp_path / "agent-home"
    agent_home.mkdir()
    monkeypatch.setattr(worker, "_AGENT_HOME", agent_home)

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeAgentClient.instances[0].kwargs["resume"] is False
    client_kwargs = _FakeAgentClient.instances[0].kwargs
    assert client_kwargs["env"]["HOME"] == str(agent_home)
    assert client_kwargs["env"]["GITHUB_TOKEN"] == ""
    assert client_kwargs["env"]["GITHUB_WEBHOOK_SECRET"] == ""
    assert client_kwargs["env"]["SKC_BOT_REPLAY_TOKEN"] == ""
    assert client_kwargs["env"]["SKC_BOT_GH_PROXY_HMAC_KEY"] == ""
    assert client_kwargs["process_kwargs"] == {}


def test_build_extra_env_stages_agent_home(tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch) -> None:
    stage_home = tmp_path / "agent-home-stage"
    agent_home = tmp_path / "agent-home"
    monkeypatch.setattr(worker, "_AGENT_HOME_STAGE", stage_home)
    monkeypatch.setattr(worker, "_AGENT_HOME", agent_home)

    agent_dir = stage_home / ".agent"
    agent_rules_dir = agent_dir / "rules"
    skc_agent_dir = stage_home / ".skc" / "agent"
    agent_rules_dir.mkdir(parents=True)
    skc_agent_dir.mkdir(parents=True)
    (agent_dir / "AGENTS.md").write_text("agent instructions\n", encoding="utf-8")
    (agent_rules_dir / "rule.md").write_text("rule\n", encoding="utf-8")
    (skc_agent_dir / "models.yml").write_text("models: []\n", encoding="utf-8")

    env = worker._build_extra_env(settings)

    assert env["HOME"] == str(agent_home)
    assert (agent_home / ".agent" / "AGENTS.md").is_file()
    assert (agent_home / ".agent" / "rules" / "rule.md").is_file()
    assert (agent_home / ".skc" / "agent" / "models.yml").is_file()
    assert (agent_home / ".agent").stat().st_mode & 0o777 == 0o755
    assert (agent_home / ".agent" / "AGENTS.md").stat().st_mode & 0o777 == 0o644
    assert (agent_home / ".agent" / "rules").stat().st_mode & 0o777 == 0o755
    assert (agent_home / ".agent" / "rules" / "rule.md").stat().st_mode & 0o777 == 0o644
    assert (agent_home / ".skc" / "agent").stat().st_mode & 0o777 == 0o755
    assert (agent_home / ".skc" / "agent" / "models.yml").stat().st_mode & 0o777 == 0o644
    assert (agent_home / ".skc" / "agent" / "config.yml").read_text() == "mcp:\n  codeMode: false\n"

    (skc_agent_dir / "config.yml").write_text("mcp:\n  codeMode: true\n", encoding="utf-8")
    worker._build_extra_env(settings)
    assert (agent_home / ".skc" / "agent" / "config.yml").read_text() == "mcp:\n  codeMode: true\n"

    # What is no longer staged goes away, and a name can change between a file and a folder.
    shutil.rmtree(agent_rules_dir)
    agent_rules_dir.write_text("now a file\n", encoding="utf-8")
    (agent_dir / "AGENTS.md").unlink()
    (agent_dir / "AGENTS.md").mkdir()
    (agent_dir / "AGENTS.md" / "more.md").write_text("now a folder\n", encoding="utf-8")
    (skc_agent_dir / "models.yml").unlink()
    (skc_agent_dir / "config.yml").unlink()
    (agent_home / ".agent" / ".unfinished").touch()  # left by a bot that was killed
    worker._build_extra_env(settings)
    files = {str(path.relative_to(agent_home)): path.read_text() for path in agent_home.rglob("*") if path.is_file()}
    assert files == {
        ".agent/AGENTS.md/more.md": "now a folder\n",
        ".agent/rules": "now a file\n",
        ".skc/agent/config.yml": "mcp:\n  codeMode: false\n",
    }


def test_agent_home_stays_complete_while_tasks_stage_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Every task stages the home again while the agents of other tasks read it."""
    stage_home = tmp_path / "agent-home-stage"
    agent_home = tmp_path / "agent-home"
    monkeypatch.setattr(worker, "_AGENT_HOME_STAGE", stage_home)
    monkeypatch.setattr(worker, "_AGENT_HOME", agent_home)
    contents = {
        ".agent/AGENTS.md": "agent instructions\n" * 10_000,
        ".agent/rules/rule.md": "rule\n" * 10_000,
        ".skc/agent/models.yml": "models: []\n" * 10_000,
    }
    for name, content in contents.items():
        staged = stage_home / name
        staged.parent.mkdir(parents=True, exist_ok=True)
        staged.write_text(content, encoding="utf-8")
        staged.chmod(0o600)  # an agent runs as another user and could not read this
    contents[".skc/agent/config.yml"] = "mcp:\n  codeMode: false\n"
    worker._stage_agent_home()

    def stage_repeatedly() -> None:
        for _ in range(25):
            worker._stage_agent_home()

    with ThreadPoolExecutor(4) as pool:
        tasks = [pool.submit(stage_repeatedly) for _ in range(4)]
        while not all(task.done() for task in tasks):
            for name, content in contents.items():
                info = (agent_home / name).stat()
                assert (name, info.st_size, stat.S_IMODE(info.st_mode)) == (name, len(content), 0o644)
    assert [task.exception() for task in tasks] == [None] * 4
    assert caplog.messages == []


@pytest.mark.asyncio
async def test_run_agent_omits_home_when_agent_home_absent(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(worker, "_AGENT_HOME", tmp_path / "missing-agent-home")

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    client_kwargs = _FakeAgentClient.instances[0].kwargs
    assert "HOME" not in client_kwargs["env"]
    assert client_kwargs["env"]["GITHUB_TOKEN"] == ""
    assert client_kwargs["env"]["GITHUB_WEBHOOK_SECRET"] == ""
    assert client_kwargs["env"]["SKC_BOT_REPLAY_TOKEN"] == ""
    assert client_kwargs["env"]["SKC_BOT_GH_PROXY_HMAC_KEY"] == ""


@pytest.mark.asyncio
async def test_run_agent_uses_workspace_xdg_dirs_without_slot(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=None)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    env = _FakeAgentClient.instances[0].kwargs["env"]
    xdg_root = inputs.workspace.root / ".skc-xdg"
    for key in ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        path = Path(env[key])
        assert path.is_relative_to(xdg_root)
        assert (path / "skc").is_dir()
    tmpdir = inputs.workspace.root / ".skc-tmp"
    assert env["TMPDIR"] == str(tmpdir)
    assert env["TMP"] == str(tmpdir)
    assert env["TEMP"] == str(tmpdir)
    assert env["GIT_CONFIG_COUNT"] == "1"
    assert env["GIT_CONFIG_KEY_0"] == "safe.directory"
    assert env["GIT_CONFIG_VALUE_0"] == str(inputs.workspace.repo_dir)
    assert env["GIT_AUTHOR_NAME"] == settings.resolved_author_name
    assert env["GIT_AUTHOR_EMAIL"] == settings.git_author_email
    assert env["GIT_COMMITTER_NAME"] == settings.resolved_author_name
    assert env["GIT_COMMITTER_EMAIL"] == settings.git_author_email
    assert tmpdir.is_dir()
    assert stat.S_IMODE(tmpdir.stat().st_mode) == 0o700


@pytest.mark.asyncio
async def test_run_agent_uses_workspace_xdg_dirs_for_slot_without_chown(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    chown_calls: list[tuple[Path, int, int]] = []
    monkeypatch.setattr("skc_bot.sandbox.platform.system", lambda: "Linux")
    monkeypatch.setattr("skc_bot.sandbox.os.geteuid", lambda: 0)
    monkeypatch.setattr("skc_bot.sandbox.os.chown", lambda path, uid, gid: chown_calls.append((Path(path), uid, gid)))

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=2001)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    env = _FakeAgentClient.instances[0].kwargs["env"]
    for key in ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        base = Path(env[key])
        assert base.is_dir()
        assert (base / "skc").is_dir()
    assert Path(env["BUN_INSTALL_CACHE_DIR"]).is_dir()
    assert chown_calls == []


@pytest.mark.asyncio
async def test_run_agent_sends_no_todo_list_on_resumed_triage(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeAgentClient.instances[0].prompts == ["x"]


@pytest.mark.asyncio
async def test_run_agent_sends_todo_list_on_fresh_triage(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeAgentClient.instances[0].prompts == ["x" + _TODO_LIST]


@pytest.mark.asyncio
async def test_run_agent_sends_todo_list_on_followup_with_resume(tmp_path: Path, settings: Settings) -> None:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    assert _FakeAgentClient.instances[0].prompts == ["x" + _TODO_LIST]


@pytest.mark.asyncio
async def test_run_agent_passes_slot_uid_user_slot_group_and_skc_extra_group(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("skc_bot.sandbox._slot_permissions_active", lambda uid: uid is not None)
    monkeypatch.setattr(worker, "_prepare_slot_runtime_env", lambda _ws, _slot: {})
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False, slot_uid=2001)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    client_kwargs = _FakeAgentClient.instances[0].kwargs
    assert client_kwargs["process_kwargs"] == {"user": 2001, "group": 2001, "extra_groups": [2000], "umask": 0o002}


@pytest.mark.asyncio
async def test_run_agent_arms_hard_timeout_timer(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    timers = []

    class FakeTimer:
        def __init__(self, interval, function):
            self.interval = interval
            self.function = function
            self.daemon = False
            self.started = False
            self.cancelled = False
            timers.append(self)

        def start(self) -> None:
            self.started = True

        def cancel(self) -> None:
            self.cancelled = True

    monkeypatch.setattr("skc_bot.worker.threading.Timer", FakeTimer)
    settings.task_timeout_seconds = 3.0
    settings.task_timeout_hard_grace_seconds = 7.0
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    assert len(timers) == 1
    timer = timers[0]
    assert timer.interval == 10.0
    assert timer.daemon is True
    assert timer.started is True
    assert timer.cancelled is True


@pytest.mark.asyncio
async def test_run_agent_hard_timeout_stops_client_and_fails(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    class FiringTimer:
        def __init__(self, interval, function):
            self.interval = interval
            self.function = function
            self.daemon = False
            self.cancelled = False

        def start(self) -> None:
            self.function()

        def cancel(self) -> None:
            self.cancelled = True

    monkeypatch.setattr("skc_bot.worker.threading.Timer", FiringTimer)
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        with pytest.raises(TimeoutError, match="hard timeout"):
            worker._run_agent_blocking(
                inputs,
                task_kind="triage_issue",
                prompt="x",
                loop=loop,
                bindings=bindings,  # type: ignore[arg-type]
            )
    finally:
        loop.close()

    fake = _FakeAgentClient.instances[0]
    assert fake.stop_calls == 1


@pytest.mark.asyncio
async def test_run_agent_cancel_hook_stops_the_client(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: list = []
    monkeypatch.setattr("skc_bot.worker.register_cancel_hook", lambda hook: captured.append(hook))
    monkeypatch.setattr("skc_bot.worker.unregister_cancel_hook", lambda: None)

    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="x",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    assert len(captured) == 1
    hook = captured[0]
    fake = _FakeAgentClient.instances[0]
    pre_stop = fake.stop_calls
    hook()  # Simulate the API/worker firing the cancel
    assert fake.stop_calls == pre_stop + 1


class _ClassifiedRow:
    """Stand-in for `db.IssueRow` carrying just `.classification`."""

    def __init__(self, classification: str | None) -> None:
        self.classification = classification


def _make_inputs_with_classification(
    tmp_path: Path,
    settings: Settings,
    *,
    classification: str | None,
) -> tuple[worker.TaskInputs, SimpleNamespace]:
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=True)
    row = _ClassifiedRow(classification) if classification else None
    inputs.db.get_issue = lambda _key: row  # type: ignore[attr-defined]
    bindings.db = inputs.db  # tools_called check uses inputs.db.get_issue
    return inputs, bindings


@pytest.mark.asyncio
async def test_run_agent_sends_reminder_when_pr_class_quits_early(tmp_path: Path, settings: Settings) -> None:
    """`bug` classified turn that never calls a terminal tool gets a reminder."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification="bug")
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeAgentClient.instances[0]
    # kickoff + 2 reminders (default SKC_BOT_TASK_COMPLETION_MAX_REMINDERS=2)
    assert len(fake.prompts) == 1 + settings.task_completion_max_reminders
    assert fake.prompts[0] == "kickoff"
    assert all("terminal action" in p.lower() or "open the pr" in p.lower() for p in fake.prompts[1:])


@pytest.mark.asyncio
async def test_run_agent_stops_reminding_after_terminal_tool(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A reminder turn that fires `gh_open_pr` halts the loop."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification="bug")

    def _on_prompt(client: _FakeAgentClient, _prompt: str) -> None:
        # The first attempt fails, so it must not count as finishing the task.
        client.kwargs["on_tool_end"]("gh_open_pr", len(client.prompts) == 2)

    monkeypatch.setattr(_FakeAgentClient, "on_prompt", _on_prompt, raising=False)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeAgentClient.instances[0]
    # kickoff + 1 reminder; second reminder NOT sent because gh_open_pr fired.
    assert len(fake.prompts) == 2, fake.prompts


@pytest.mark.asyncio
async def test_run_agent_skips_reminder_for_non_pr_classification(tmp_path: Path, settings: Settings) -> None:
    """`question` classified turns are not enforced — no reminder."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification="question")
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeAgentClient.instances[0]
    assert len(fake.prompts) == 1


@pytest.mark.asyncio
async def test_run_agent_skips_reminder_when_unclassified(tmp_path: Path, settings: Settings) -> None:
    """No classification (agent quit before classify_issue) → no reminder."""
    inputs, bindings = _make_inputs_with_classification(tmp_path, settings, classification=None)
    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="triage_issue",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()
    fake = _FakeAgentClient.instances[0]
    assert len(fake.prompts) == 1


# ---------------------------------------------------------------------------
# Dirty-state watchdog
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_agent_sends_dirty_state_reminder_when_worktree_has_unpushed_work(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Agent ended its turn with unpushed commits → reminder fires; clean → loop exits."""
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    dirty = DirtyState(uncommitted=2, unpushed=1, summary="Unpushed commits (1):\nabc1234 wip")
    clean = DirtyState(uncommitted=0, unpushed=0, summary="")
    states = iter([dirty, clean])
    monkeypatch.setattr(worker, "_probe_workspace_dirty", lambda _ws, _slot: next(states, clean))

    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeAgentClient.instances[0]
    assert len(fake.prompts) == 2, fake.prompts
    reminder = fake.prompts[1]
    assert "Unpushed commits" in reminder
    assert "abc1234" in reminder
    assert "{{" not in reminder, "template placeholder leaked"


@pytest.mark.asyncio
async def test_run_agent_skips_dirty_state_reminder_when_worktree_is_clean(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Clean worktree at end of turn → no extra prompts."""
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    monkeypatch.setattr(
        worker,
        "_probe_workspace_dirty",
        lambda _ws, _slot: DirtyState(uncommitted=0, unpushed=0, summary=""),
    )

    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeAgentClient.instances[0]
    assert len(fake.prompts) == 1


@pytest.mark.asyncio
async def test_run_agent_caps_dirty_state_reminders_at_budget(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Persistently dirty workspace must not loop past the reminder budget."""
    inputs, bindings = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    dirty = DirtyState(uncommitted=1, unpushed=0, summary="Uncommitted changes (1):\n?? oops.txt")
    monkeypatch.setattr(worker, "_probe_workspace_dirty", lambda _ws, _slot: dirty)

    loop = asyncio.new_event_loop()
    try:
        worker._run_agent_blocking(
            inputs,
            task_kind="handle_comment",
            prompt="kickoff",
            loop=loop,
            bindings=bindings,  # type: ignore[arg-type]
        )
    finally:
        loop.close()

    fake = _FakeAgentClient.instances[0]
    # kickoff + N reminders, capped at the configured budget (default 2).
    assert len(fake.prompts) == 1 + settings.task_completion_max_reminders


# ---------------------------------------------------------------------------
# Natives-cache capture-on-success
# ---------------------------------------------------------------------------


class _RecordingNativesCache:
    """Test double for `NativesCache`: records `capture` calls, optionally
    raises so we can verify exception swallowing."""

    def __init__(self, *, raise_on_capture: bool = False) -> None:
        self.capture_calls: list[tuple[str, str, Path]] = []
        self.raise_on_capture = raise_on_capture

    def capture(self, repo: str, key: str, native_dir: Path, **_kwargs) -> Path | None:
        self.capture_calls.append((repo, key, native_dir))
        if self.raise_on_capture:
            raise RuntimeError("simulated cache failure")
        return native_dir


def _make_capture_inputs(
    tmp_path: Path,
    settings: Settings,
    *,
    cache: _RecordingNativesCache | None,
    with_native_artifacts: bool,
) -> worker.TaskInputs:
    """Build a `TaskInputs` whose workspace optionally has built natives."""
    inputs, _ = _make_inputs(tmp_path, settings, session_has_jsonl=False)
    # Replace the SimpleNamespace workspace with one carrying the fields
    # `_capture_natives_cache` needs (workspace_key + repo_full_name).
    ws = SimpleNamespace(
        root=inputs.workspace.root,
        session_dir=inputs.workspace.session_dir,
        repo_dir=inputs.workspace.repo_dir,
        branch=inputs.workspace.branch,
        workspace_key="acme__widgets__1",
        repo_full_name="acme/widgets",
    )
    if with_native_artifacts:
        native_dir = ws.repo_dir / "packages" / "natives" / "native"
        native_dir.mkdir(parents=True)
        (native_dir / "skc_natives.linux-arm64.node").write_bytes(b"ELFx")
        (native_dir / "index.d.ts").write_text("")
        (native_dir / "index.js").write_text("")
        (native_dir / "embedded-addon.js").write_text("")
    return worker.TaskInputs(
        settings=settings,
        db=inputs.db,
        github=inputs.github,
        git_transport=inputs.git_transport,
        repo=inputs.repo,
        issue=inputs.issue,
        workspace=ws,  # type: ignore[arg-type]
        delivery_id=inputs.delivery_id,
        attempts=inputs.attempts,
        slot_uid=inputs.slot_uid,
        natives_cache=cache,  # type: ignore[arg-type]
    )


def test_capture_natives_cache_no_op_without_cache(tmp_path: Path, settings: Settings) -> None:
    inputs = _make_capture_inputs(tmp_path, settings, cache=None, with_native_artifacts=True)
    # Just must not raise.
    worker._capture_natives_cache(inputs)


def test_capture_natives_cache_skips_without_artifacts(tmp_path: Path, settings: Settings) -> None:
    cache = _RecordingNativesCache()
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=False)
    worker._capture_natives_cache(inputs)
    # No artifacts → no key compute, no capture.
    assert cache.capture_calls == []


def test_capture_natives_cache_swallows_key_compute_failure(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = _RecordingNativesCache()
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=True)
    # Repo dir is not a git repo → natives_compute_key raises.
    # Already true for the SimpleNamespace workspace (repo_dir is plain tmp dir).
    worker._capture_natives_cache(inputs)
    assert cache.capture_calls == []


def test_capture_natives_cache_swallows_capture_exception(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = _RecordingNativesCache(raise_on_capture=True)
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=True)
    # Bypass git: stub the key compute so capture is reached.
    monkeypatch.setattr(worker, "natives_compute_key", lambda _repo_dir, slot_uid: "deadbeef")
    # Must not propagate the RuntimeError.
    worker._capture_natives_cache(inputs)
    assert len(cache.capture_calls) == 1


def test_capture_natives_cache_records_on_success(
    tmp_path: Path, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = _RecordingNativesCache()
    inputs = _make_capture_inputs(tmp_path, settings, cache=cache, with_native_artifacts=True)
    monkeypatch.setattr(worker, "natives_compute_key", lambda _repo_dir, slot_uid: "cafef00d")
    worker._capture_natives_cache(inputs)
    assert len(cache.capture_calls) == 1
    repo, key, native_dir = cache.capture_calls[0]
    assert repo == "acme/widgets"
    assert key == "cafef00d"
    assert native_dir == inputs.workspace.repo_dir / "packages" / "natives" / "native"
