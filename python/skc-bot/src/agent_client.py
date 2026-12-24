"""Runs `skc` for one task and serves the bot's host tools to it.

Each prompt is one `skc --print --mode json` process. The conversation carries
over because later prompts pass `--continue` with the same session directory.

The host tools stay in this process, where the GitHub credentials are. `skc`
reaches them as an MCP server on 127.0.0.1, with a token that lives as long as
the task and is readable only by the task's slot.
"""

from __future__ import annotations

import json
import logging
import os
import secrets
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable, Collection, Mapping, Sequence
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from skc_rpc import HostTool, HostToolContext, RpcCommandError

log = logging.getLogger(__name__)

# `skc` names an MCP tool `mcp__<server>_<tool>`; prompts/system_append.md tells the agent so.
MCP_SERVER_NAME = "bot"
_MAX_REQUEST_BYTES = 8 * 1024 * 1024
_STOP_GRACE_SECONDS = 5.0
_CONFIG_DIR_PREFIX = "skc-bot-mcp-"


class AgentError(RuntimeError):
    """`skc` failed, was stopped, or ended without an answer."""


class AgentClient:
    def __init__(
        self,
        *,
        executable: str,
        cwd: Path,
        session_dir: Path,
        env: Mapping[str, str],
        model: str,
        provider: str | None,
        thinking: str | None,
        append_system_prompt: str,
        tools: Sequence[HostTool[Any, Any]],
        on_tool_end: Callable[[str, bool], None],
        tool_timeout: float,
        resume: bool,
        process_kwargs: Mapping[str, Any],
    ) -> None:
        self._executable = executable
        self._cwd = cwd
        self._session_dir = session_dir
        self._env = env
        self._model = model
        self._provider = provider
        self._thinking = thinking
        self._append_system_prompt = append_system_prompt
        self._tools = {tool.name: tool for tool in tools}
        self._on_tool_end = on_tool_end
        self._tool_timeout = tool_timeout
        self._resume = resume
        self._process_kwargs = process_kwargs
        self._lock = threading.Lock()
        self._process: subprocess.Popen[bytes] | None = None
        self._stopped = threading.Event()

    def __enter__(self) -> AgentClient:
        token = secrets.token_urlsafe(32)
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _mcp_handler(self, token))
        # `skc` refuses a config path with a symlink in it, such as macOS's /var.
        self._config_dir = Path(tempfile.mkdtemp(prefix=_CONFIG_DIR_PREFIX)).resolve()
        try:
            config = self._config_dir / "mcp.json"
            server = {
                "type": "http",
                "url": f"http://127.0.0.1:{self._server.server_port}/mcp",
                "headers": {"Authorization": f"Bearer {token}"},
                "timeout": int(self._tool_timeout * 1000),
            }
            config.touch(mode=0o600)
            config.write_text(json.dumps({"mcpServers": {MCP_SERVER_NAME: server}}), encoding="utf-8")
            slot_uid = self._process_kwargs.get("user")
            if slot_uid is not None:
                os.chown(config, slot_uid, -1)
                os.chown(self._config_dir, slot_uid, -1)
        except BaseException:
            self._server.server_close()
            shutil.rmtree(self._config_dir, ignore_errors=True)
            raise
        threading.Thread(target=self._server.serve_forever, name="skc-bot-mcp", daemon=True).start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.stop()
        self._server.shutdown()
        self._server.server_close()
        shutil.rmtree(self._config_dir, ignore_errors=True)

    def stop(self) -> None:
        """End the running prompt and refuse new ones. Safe to call from any thread, more than once."""
        self._stopped.set()
        with self._lock:
            process = self._process
        if process is not None:
            _terminate(process)

    def run(self, prompt: str, *, timeout: float) -> str:
        """Send one prompt and return the agent's last answer."""
        # Files instead of pipes: neither side can block on a full pipe while the other waits.
        with tempfile.TemporaryFile() as stdin, tempfile.TemporaryFile() as stderr:
            stdin.write(prompt.encode())
            stdin.seek(0)
            with self._lock:
                if self._stopped.is_set():
                    raise AgentError("skc was stopped")
                process = self._process = subprocess.Popen(
                    self._command(),
                    cwd=self._cwd,
                    env={**os.environ, **self._env},
                    stdin=stdin,
                    stdout=subprocess.PIPE,
                    stderr=stderr,
                    start_new_session=True,
                    **self._process_kwargs,
                )
            self._resume = True
            timed_out = threading.Event()

            def _expire() -> None:
                timed_out.set()
                _terminate(process)

            timer = threading.Timer(timeout, _expire)
            timer.daemon = True
            timer.start()
            try:
                assert process.stdout is not None
                with process.stdout:
                    answer = _last_assistant_message(process.stdout)
                returncode = process.wait()
            finally:
                timer.cancel()
                _terminate(process)
                with self._lock:
                    self._process = None
            stderr.seek(0)
            detail = stderr.read().decode(errors="replace").strip()[-2000:]

        if self._stopped.is_set():
            raise AgentError("skc was stopped")
        if timed_out.is_set():
            raise AgentError(f"skc did not finish within {timeout:g} seconds")
        if returncode != 0:
            raise AgentError(f"skc exited with code {returncode}: {detail}")
        if answer is None:
            raise AgentError(f"skc ended without an answer: {detail}")
        if answer.get("stopReason") in ("error", "aborted"):
            raise AgentError(f"skc could not finish: {answer.get('errorMessage') or answer['stopReason']}")
        return "".join(part["text"] for part in answer.get("content", ()) if part.get("type") == "text")

    def _command(self) -> list[str]:
        command = [
            self._executable,
            "--print",
            "--mode=json",
            "--no-title",
            f"--session-dir={self._session_dir}",
            f"--mcp-config={self._config_dir / 'mcp.json'}",
            f"--model={self._model}",
            f"--append-system-prompt={self._append_system_prompt}",
        ]
        if self._provider:
            command.append(f"--provider={self._provider}")
        if self._thinking:
            command.append(f"--thinking={self._thinking}")
        if self._resume:
            command.append("--continue")
        return command

    def _call_tool(self, name: object, arguments: object, call_id: str) -> dict[str, Any]:
        tool = self._tools.get(name) if isinstance(name, str) else None
        if tool is None:
            return _tool_error(f"Unknown tool: {name}")
        if not isinstance(arguments, dict):
            return _tool_error("Tool arguments must be an object")
        # The bot's tools report through their return value, so there is nowhere to send partial results.
        context = HostToolContext(tool_call_id=call_id, _cancel_event=self._stopped, _send_update=lambda _update: None)
        try:
            result = tool.normalize_result(tool.execute(tool.parse_params(arguments), context))
        except Exception as exc:  # noqa: BLE001 — the agent has to see why its call failed
            self._on_tool_end(tool.name, False)
            # `str()` of a command error repeats the message as a dict.
            return _tool_error(exc.command if isinstance(exc, RpcCommandError) else str(exc))
        self._on_tool_end(tool.name, True)
        return {"content": result.get("content", [])}

    def _handle(self, method: object, params: dict[str, Any], request_id: object) -> dict[str, Any] | None:
        if method == "initialize":
            return {
                "protocolVersion": params.get("protocolVersion", "2025-03-26"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "skc-bot", "version": "1"},
            }
        if method == "ping":
            return {}
        if method == "tools/list":
            return {
                "tools": [
                    {"name": tool.name, "description": tool.description, "inputSchema": tool.parameters}
                    for tool in self._tools.values()
                ]
            }
        if method == "tools/call":
            return self._call_tool(params.get("name"), params.get("arguments") or {}, str(request_id))
        return None


def remove_leftover_config_dirs(slot_uids: Collection[int], longest_task: float) -> None:
    """Delete the config folders of a bot that was killed. Call this before the first task starts.

    Nobody uses a folder owned by a slot any more: when a bot starts, it kills everything that runs as its slots.
    A folder owned by the bot's own user may belong to a second bot that is in the middle of a task, and that
    bot's time limit is not known here. So it must be a day old, or older than `longest_task` if that is more.
    """
    expired = time.time() - max(longest_task, 24 * 60 * 60)
    for path in Path(tempfile.gettempdir()).glob(f"{_CONFIG_DIR_PREFIX}*"):
        try:
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode) and (
                info.st_uid in slot_uids or (info.st_uid == os.geteuid() and info.st_mtime < expired)
            ):
                shutil.rmtree(path)
                log.info("removed leftover config folder", extra={"path": str(path)})
        except Exception as exc:  # noqa: BLE001 — an agent can fill its folder with anything; the bot must still start
            log.warning("Failed to remove leftover config folder %s: %s", path, exc)


def _tool_error(message: str) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": message}], "isError": True}


def _last_assistant_message(lines: Any) -> dict[str, Any] | None:
    last: dict[str, Any] | None = None
    for line in lines:
        # Every streamed token is a line of its own, so skip the rest without parsing it.
        if not line.startswith(b'{"type":"message_end"'):
            continue
        message = json.loads(line)["message"]
        if message.get("role") == "assistant":
            last = message
    return last


def _terminate(process: subprocess.Popen[bytes]) -> None:
    """End `skc` and everything in its process group. The group can outlive `skc` itself."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        try:
            process.wait(_STOP_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            continue


def _mcp_handler(client: AgentClient, token: str) -> type[BaseHTTPRequestHandler]:
    expected = f"Bearer {token}".encode()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            pass

        def _reply(self, status: int, payload: object | None = None) -> None:
            body = b"" if payload is None else json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _refuse(self, status: int) -> None:
            self.close_connection = True  # The body was not read, so the connection cannot be used again.
            self._reply(status)

        def do_GET(self) -> None:
            self._refuse(405)

        do_DELETE = do_GET

        def do_POST(self) -> None:
            if not secrets.compare_digest(self.headers.get("Authorization", "").encode(), expected):
                return self._refuse(401)
            length = self.headers.get("Content-Length", "")
            if not length.isascii() or not length.isdigit() or int(length) > _MAX_REQUEST_BYTES:
                return self._refuse(413)
            try:
                message = json.loads(self.rfile.read(int(length)))
            except ValueError:
                return self._refuse(400)
            if not isinstance(message, dict):
                return self._refuse(400)
            if "id" not in message:
                return self._reply(202)
            params = message.get("params")
            result = client._handle(message.get("method"), params if isinstance(params, dict) else {}, message["id"])
            reply: dict[str, Any] = {"jsonrpc": "2.0", "id": message["id"]}
            if result is None:
                reply["error"] = {"code": -32601, "message": "Method not found"}
            else:
                reply["result"] = result
            try:
                self._reply(200, reply)
            except (BrokenPipeError, ConnectionResetError):
                log.debug("skc closed the connection before the tool answered")

    return Handler


__all__ = ["AgentClient", "AgentError", "remove_leftover_config_dirs"]
