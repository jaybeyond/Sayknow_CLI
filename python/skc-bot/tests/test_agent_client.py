"""`AgentClient` against a stand-in `skc` that talks to the real tool server."""

from __future__ import annotations

import http.client
import json
import os
import stat
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from skc_rpc import RpcCommandError, host_tool

from skc_bot.agent_client import AgentClient, AgentError, remove_leftover_config_dirs

_FAKE_SKC = """#!{python}
import json, os, signal, subprocess, sys, time, urllib.request
prompt = sys.stdin.read()
options = dict(arg[2:].split("=", 1) for arg in sys.argv[1:] if "=" in arg)
server = json.load(open(options["mcp-config"]))["mcpServers"]["bot"]

def call(method, **params):
    body = json.dumps({{"jsonrpc": "2.0", "id": 1, "method": method, "params": params}}).encode()
    request = urllib.request.Request(server["url"], body, {{**server["headers"], "Content-Type": "application/json"}})
    return json.load(urllib.request.urlopen(request))["result"]

def say(text, **extra):
    message = {{"role": "assistant", "content": [{{"type": "text", "text": text}}], "stopReason": "stop", **extra}}
    print(json.dumps({{"type": "message_update", "message": message}}, separators=(",", ":")), flush=True)
    print(json.dumps({{"type": "message_end", "message": message}}, separators=(",", ":")), flush=True)

if prompt.startswith("call "):
    _, tool, arguments = prompt.split(" ", 2)
    say("thinking")
    say(json.dumps(call("tools/call", name=tool, arguments=json.loads(arguments))))
elif prompt == "list":
    say(json.dumps(call("tools/list")))
elif prompt == "argv":
    say(json.dumps(sys.argv[1:]))
elif prompt == "echo" or len(prompt) > 100_000:
    say(str(len(prompt)))
elif prompt == "hang":
    child = subprocess.Popen(["sleep", "60"])
    open("child", "w").write(str(child.pid))
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    time.sleep(60)
elif prompt == "model error":
    say("", stopReason="error", errorMessage="quota exceeded")
elif prompt == "crash":
    print("no such model", file=sys.stderr)
    sys.exit(3)
"""


@pytest.fixture
def make_client(tmp_path: Path):
    skc = tmp_path / "skc"
    skc.write_text(_FAKE_SKC.format(python=sys.executable), encoding="utf-8")
    skc.chmod(0o755)

    def post(args: dict, _ctx) -> str:
        if args.get("body") == "refuse":
            raise RpcCommandError("GitHub said no", error={"message": "GitHub said no"})
        return f"posted {args['body']}"

    ended: list[tuple[str, bool]] = []

    def make(**overrides) -> AgentClient:
        return AgentClient(
            **{
                "executable": str(skc),
                "cwd": tmp_path,
                "session_dir": tmp_path / "session",
                "env": {},
                "model": "m",
                "provider": None,
                "thinking": "high",
                "append_system_prompt": "SYS",
                "tools": [
                    host_tool(name="gh_post_comment", description="Post", parameters={"type": "object"}, execute=post)
                ],
                "on_tool_end": lambda name, ok: ended.append((name, ok)),
                "tool_timeout": 60.0,
                "resume": False,
                "process_kwargs": {},
                **overrides,
            }
        )

    make.ended = ended  # type: ignore[attr-defined]
    return make


def test_agent_calls_host_tools_and_answers(make_client) -> None:
    with make_client() as client:
        listed = json.loads(client.run("list", timeout=30))
        assert [tool["name"] for tool in listed["tools"]] == ["gh_post_comment"]
        assert json.loads(client.run('call gh_post_comment {"body": "hi"}', timeout=30)) == {
            "content": [{"type": "text", "text": "posted hi"}]
        }
        refused = json.loads(client.run('call gh_post_comment {"body": "refuse"}', timeout=30))
        assert refused["isError"] is True
        assert refused["content"][0]["text"] == "GitHub said no"
        assert json.loads(client.run("call gh_delete_repo {}", timeout=30))["isError"] is True
    assert make_client.ended == [("gh_post_comment", True), ("gh_post_comment", False)]


def test_later_prompts_continue_the_session(make_client) -> None:
    with make_client() as client:
        assert "--continue" not in json.loads(client.run("argv", timeout=30))
        assert "--continue" in json.loads(client.run("argv", timeout=30))
        # Longer than Linux allows for one argument.
        assert client.run("x" * 300_000, timeout=30) == "300000"


def test_tool_server_needs_the_token_and_ends_with_the_task(make_client) -> None:
    call = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    with make_client() as client:
        config = client._config_dir / "mcp.json"
        assert stat.S_IMODE(config.stat().st_mode) == 0o600
        assert stat.S_IMODE(config.parent.stat().st_mode) == 0o700
        server = json.loads(config.read_text())["mcpServers"]["bot"]
        address = urlsplit(server["url"])
        assert address.hostname == "127.0.0.1"

        def status(headers: dict[str, str]) -> int:
            connection = http.client.HTTPConnection(address.hostname, address.port, timeout=10)
            connection.request("POST", "/mcp", call, headers)
            return connection.getresponse().status

        assert status({}) == 401
        assert status({"Authorization": "Bearer wrong"}) == 401
        assert status(server["headers"]) == 200
    assert not config.parent.exists()
    with pytest.raises(ConnectionRefusedError):
        status(server["headers"])


@pytest.mark.parametrize(
    ("prompt", "message"),
    [
        ("model error", "quota exceeded"),
        ("crash", "code 3: no such model"),
        ("say nothing", "without an answer"),
    ],
)
def test_failures_are_reported(make_client, prompt: str, message: str) -> None:
    with make_client() as client, pytest.raises(AgentError, match=message):
        client.run(prompt, timeout=30)


def _wait_until_gone(pid: int) -> None:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.05)
    pytest.fail(f"process {pid} is still running")


@pytest.mark.parametrize("how", ["stop", "timeout"])
def test_stop_and_timeout_end_skc_and_its_children(
    make_client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, how: str
) -> None:
    monkeypatch.setattr("skc_bot.agent_client._STOP_GRACE_SECONDS", 0.2)
    child = tmp_path / "child"
    with make_client() as client:
        if how == "stop":

            def stop_once_running() -> None:
                while not child.exists() or not child.read_text():
                    time.sleep(0.02)
                client.stop()

            threading.Thread(target=stop_once_running, daemon=True).start()
        with pytest.raises(AgentError, match="stopped" if how == "stop" else "did not finish"):
            client.run("hang", timeout=30 if how == "stop" else 1)
        if how == "stop":
            with pytest.raises(AgentError, match="stopped"):
                client.run("list", timeout=30)
    _wait_until_gone(int(child.read_text()))


@pytest.mark.parametrize(
    ("owner", "age_hours", "longest_task_hours", "removed"),
    [
        ("slot", 0, 1, True),  # its agent was killed when the bot started
        ("bot", 23, 1, False),  # a second bot may allow longer tasks than this one
        ("bot", 25, 1, True),
        ("bot", 25, 48, False),
        ("stranger", 25, 1, False),
    ],
)
def test_leftover_config_folder_is_removed_once_no_task_can_use_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, owner: str, age_hours: int, longest_task_hours: int, removed: bool
) -> None:
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    folder = tmp_path / "skc-bot-mcp-x"
    folder.mkdir()
    created = time.time() - age_hours * 3600
    os.utime(folder, (created, created))
    uid = os.geteuid()
    if owner != "bot":
        monkeypatch.setattr(os, "geteuid", lambda: uid + 1)

    remove_leftover_config_dirs((uid,) if owner == "slot" else (), longest_task=longest_task_hours * 3600)

    assert folder.exists() is not removed


def test_leftover_config_folder_that_cannot_be_removed_does_not_stop_the_bot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def rmtree(_path: Path) -> None:
        raise RecursionError("too many folders inside each other")

    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.setattr("skc_bot.agent_client.shutil.rmtree", rmtree)
    (tmp_path / "skc-bot-mcp-x").mkdir()

    remove_leftover_config_dirs((os.geteuid(),), longest_task=0)

    assert "too many folders inside each other" in caplog.text
