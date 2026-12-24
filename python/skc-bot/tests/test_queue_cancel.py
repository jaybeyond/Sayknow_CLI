"""Cancellation primitives on WorkerPool.

These tests stay at the public-ish surface of `WorkerPool` — they exercise the
hook registration contextvar that workers use and verify the dispatcher marks
cancelled events as failed with the documented marker. They do NOT spin up a
real skc subprocess; that's covered by the integration smoke test.
"""

from __future__ import annotations

import asyncio
import os
import sqlite3
import tempfile
import threading
from pathlib import Path

import pytest

from skc_bot.cancellation import (
    clear_current_event,
    register_cancel_hook,
    set_current_event,
    unregister_cancel_hook,
)
from skc_bot.config import Settings
from skc_bot.db import Database, EventRow
from skc_bot.queue import WorkerPool
from skc_bot.slot_pool import SlotPool


class _StubGitHub:
    """Sentinel; queue tests don't talk to GitHub."""


class _StubSandbox:
    """Sentinel; queue tests don't touch the workspace pool."""

    natives_cache = None


class _StubGitTransport:
    """Sentinel; queue tests don't push."""


def _make_pool(settings: Settings, db: Database) -> WorkerPool:
    return WorkerPool(
        settings=settings,
        db=db,
        github=_StubGitHub(),  # type: ignore[arg-type]
        sandbox=_StubSandbox(),  # type: ignore[arg-type]
        git_transport=_StubGitTransport(),  # type: ignore[arg-type]
        slot_pool=SlotPool(),
    )


def _row(delivery: str = "d1") -> EventRow:
    return EventRow(
        delivery_id=delivery,
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        received_at="2026-01-01T00:00:00Z",
        state="running",
        attempts=1,
        last_error=None,
    )


@pytest.mark.asyncio
async def test_cancel_fires_hook_armed_by_worker(settings: Settings, db: Database) -> None:
    """A worker that armed a hook gets it invoked when cancel_event runs."""
    pool = _make_pool(settings, db)
    row = _row()

    fired = asyncio.Event()

    async def fake_worker() -> None:
        # Mimic _run_event entering its contextvar scope: the helpers below are
        # what worker.py invokes from inside the asyncio.to_thread call.
        token = set_current_event(pool, row.delivery_id)
        try:
            await asyncio.to_thread(register_cancel_hook, fired.set)
            # Park until somebody fires the hook.
            await fired.wait()
        finally:
            await asyncio.to_thread(unregister_cancel_hook)
            clear_current_event(token)

    worker = asyncio.create_task(fake_worker())
    # Give the worker a tick to register.
    for _ in range(20):
        await asyncio.sleep(0)
        if row.delivery_id in pool._cancel_hooks:  # noqa: SLF001 — test inspecting state
            break
    assert row.delivery_id in pool._cancel_hooks  # noqa: SLF001

    assert await pool.cancel_event(row.delivery_id) is True
    await asyncio.wait_for(worker, timeout=1.0)
    assert row.delivery_id in pool._cancelled  # noqa: SLF001
    # Hook is consumed.
    assert row.delivery_id not in pool._cancel_hooks  # noqa: SLF001


@pytest.mark.asyncio
async def test_cancel_before_arm_fires_immediately(settings: Settings, db: Database) -> None:
    """Cancelling before the worker arms must still terminate it on register."""
    pool = _make_pool(settings, db)
    row = _row("d2")

    # Cancel is requested before any worker has armed a hook.
    assert await pool.cancel_event(row.delivery_id) is False
    assert row.delivery_id in pool._cancelled  # noqa: SLF001

    # When the worker eventually registers, the hook must fire synchronously.
    calls: list[int] = []
    token = set_current_event(pool, row.delivery_id)
    try:
        register_cancel_hook(lambda: calls.append(1))
    finally:
        clear_current_event(token)

    assert calls == [1]
    # Late-armed hook is NOT retained; cancel state is one-shot.
    assert row.delivery_id not in pool._cancel_hooks  # noqa: SLF001


@pytest.mark.asyncio
async def test_dispatch_marks_cancelled_event_failed_with_marker(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A dispatch that observed cancellation marks the row failed + 'cancelled by operator'."""
    pool = _make_pool(settings, db)

    db.record_event(
        delivery_id="d3",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        state="running",
    )
    row = _row("d3")

    async def fake_dispatch(self: WorkerPool, r: EventRow, *, slot_uid: int | None = None) -> None:
        # Simulate cancellation hitting mid-task and the skc subprocess raising.
        await pool.cancel_event(r.delivery_id)
        raise RuntimeError("subprocess died")

    monkeypatch.setattr(WorkerPool, "_dispatch", fake_dispatch)
    await pool._run_event(row)  # noqa: SLF001 — testing the dispatcher branch directly

    stored = db.get_event("d3")
    assert stored is not None
    assert stored.state == "failed"
    assert stored.last_error == "cancelled by operator"
    # State is cleared for future events.
    assert row.delivery_id not in pool._cancelled  # noqa: SLF001
    assert row.delivery_id not in pool._cancel_hooks  # noqa: SLF001


@pytest.mark.asyncio
async def test_non_cancelled_failure_keeps_real_traceback(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A garden-variety dispatch failure still records the traceback path."""
    pool = _make_pool(settings, db)
    db.record_event(
        delivery_id="d4",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        state="running",
    )
    row = _row("d4")

    async def fake_dispatch(self: WorkerPool, r: EventRow, *, slot_uid: int | None = None) -> None:
        raise ValueError("boom 42")

    monkeypatch.setattr(WorkerPool, "_dispatch", fake_dispatch)
    await pool._run_event(row)  # noqa: SLF001

    stored = db.get_event("d4")
    assert stored is not None
    assert stored.state == "failed"
    assert stored.last_error is not None
    assert "boom 42" in stored.last_error
    assert "cancelled by operator" not in stored.last_error


@pytest.mark.asyncio
async def test_run_event_marks_failed_when_not_shutting_down(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When `_shutting_down` is False, a dispatch failure still marks the row failed."""
    pool = _make_pool(settings, db)
    assert pool._shutting_down is False  # noqa: SLF001
    db.record_event(
        delivery_id="d5",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        state="running",
    )
    row = _row("d5")

    async def fake_dispatch(self: WorkerPool, r: EventRow, *, slot_uid: int | None = None) -> None:
        raise RuntimeError("regular failure")

    monkeypatch.setattr(WorkerPool, "_dispatch", fake_dispatch)
    await pool._run_event(row)  # noqa: SLF001

    stored = db.get_event("d5")
    assert stored is not None
    assert stored.state == "failed"
    assert stored.last_error is not None
    assert "regular failure" in stored.last_error


@pytest.mark.asyncio
async def test_cancel_unknown_delivery_returns_false(settings: Settings, db: Database) -> None:
    """Cancelling an unknown delivery is a no-op that returns False."""
    pool = _make_pool(settings, db)
    assert await pool.cancel_event("never-existed") is False
    # The set still records the request — a later register would fire — but
    # since no worker is armed, the cancel is harmless.
    assert "never-existed" in pool._cancelled  # noqa: SLF001


@pytest.mark.asyncio
async def test_busy_issue_does_not_hold_up_the_queue(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A run can take 40 minutes; only events of the same issue may wait for it."""
    for delivery, number in (("first", 1), ("same-issue", 1), ("other-issue", 2)):
        db.record_event(
            delivery_id=delivery,
            event_type="issues",
            repo="octo/widget",
            issue_key=f"octo/widget#{number}",
            payload={"action": "opened"},
        )
    started = {name: asyncio.Event() for name in ("first", "same-issue", "other-issue")}
    finish_first = asyncio.Event()

    async def dispatch(self: WorkerPool, row: EventRow, *, slot_uid: int | None = None) -> None:
        started[row.delivery_id].set()
        if row.delivery_id == "first":
            await finish_first.wait()

    monkeypatch.setattr(WorkerPool, "_dispatch", dispatch)
    pool = _make_pool(settings, db)
    await pool.start()
    try:
        # Well below the dispatcher's 10 s poll.
        await asyncio.wait_for(started["other-issue"].wait(), timeout=3)
        assert not started["same-issue"].is_set()
        finish_first.set()
        await asyncio.wait_for(started["same-issue"].wait(), timeout=3)
    finally:
        finish_first.set()
        await pool.stop(drain_timeout=1)
    row = db.get_event("same-issue")
    assert row is not None
    assert row.attempts == 1


@pytest.mark.asyncio
async def test_idle_dispatcher_deletes_expired_rows(settings: Settings, db: Database) -> None:
    for index in range(201):  # one more than a batch
        db.record_event(delivery_id=f"old-{index}", event_type="issues", repo=None, issue_key=None, payload={})
        db.mark_event(f"old-{index}", "done")
    db._conn.execute("UPDATE events SET received_at='2020', finished_at='2020'")  # noqa: SLF001
    pool = _make_pool(settings, db)

    settings.retention_days = 0  # keep forever
    assert await pool._prune() is False  # noqa: SLF001
    assert db.event_state_counts()["done"] == 201

    settings.retention_days = 30
    await pool.start()
    try:
        async with asyncio.timeout(3):  # well below the dispatcher's 10 s poll
            while db.event_state_counts()["done"]:
                await asyncio.sleep(0.01)
    finally:
        await pool.stop()


@pytest.mark.asyncio
async def test_dispatcher_survives_a_failed_prune(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    pruned, dispatched = asyncio.Event(), asyncio.Event()

    async def dispatch(self: WorkerPool, row: EventRow, *, slot_uid: int | None = None) -> None:
        dispatched.set()

    async def wake_dispatcher() -> None:
        await pruned.wait()
        db.record_event(delivery_id="next", event_type="issues", repo=None, issue_key=None, payload={})
        pool.wake()
        await dispatched.wait()

    loop = asyncio.get_running_loop()

    def prune(**_kwargs: object) -> int:
        loop.call_soon_threadsafe(pruned.set)
        raise sqlite3.OperationalError("database or disk is full")

    monkeypatch.setattr(WorkerPool, "_dispatch", dispatch)
    monkeypatch.setattr(db, "prune", prune)
    pool = _make_pool(settings, db)
    await pool.start()
    try:
        await asyncio.wait_for(wake_dispatcher(), timeout=3)
    finally:
        await pool.stop()


@pytest.mark.asyncio
async def test_running_agents_leave_a_thread_for_cancel_hooks(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every running agent blocks a thread, and asyncio's default pool has only CPUs + 4."""
    monkeypatch.setattr("os.cpu_count", lambda: 1)
    pool = _make_pool(settings, db)
    await pool.start()
    agents_done = threading.Event()
    agents = [asyncio.create_task(asyncio.to_thread(agents_done.wait)) for _ in range(settings.max_concurrency)]
    await asyncio.sleep(0)
    cancelled = threading.Event()
    pool._cancel_hooks["d-stuck"] = cancelled.set  # noqa: SLF001
    try:
        assert await asyncio.wait_for(pool.cancel_event("d-stuck"), timeout=3)
        assert cancelled.is_set()
    finally:
        agents_done.set()
        await asyncio.gather(*agents)
        await pool.stop()


@pytest.mark.asyncio
async def test_start_reaps_configured_slot_uids(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[object] = []
    monkeypatch.setattr("skc_bot.queue._reap_slot", lambda uid: calls.append(uid))
    monkeypatch.setattr("skc_bot.queue.remove_leftover_config_dirs", lambda slot_uids, **_: calls.append(slot_uids))
    pool = WorkerPool(
        settings=settings,
        db=db,
        github=_StubGitHub(),  # type: ignore[arg-type]
        sandbox=_StubSandbox(),  # type: ignore[arg-type]
        git_transport=_StubGitTransport(),  # type: ignore[arg-type]
        slot_pool=SlotPool([2001, 2002]),
    )

    await pool.start()
    try:
        # The folders go last: until then, an agent that is still running may use one.
        assert calls in ([2001, 2002, (2001, 2002)], [2002, 2001, (2001, 2002)])
    finally:
        await pool.stop(drain_timeout=0.01, kill_timeout=0.01)


@pytest.mark.asyncio
async def test_start_removes_the_config_folder_of_a_killed_bot(
    tmp_path: Path, settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    temp = tmp_path / "temp"
    for folder in ("skc-bot-mcp-leftover", "skc-bot-mcp-second-bot", "unrelated"):
        (temp / folder).mkdir(parents=True)
        (temp / folder / "mcp.json").touch()
    (temp / "skc-bot-mcp-link").symlink_to(temp / "unrelated")
    (temp / "skc-bot-mcp-file").touch()
    for old in ("skc-bot-mcp-leftover", "skc-bot-mcp-link", "skc-bot-mcp-file", "unrelated"):
        os.utime(temp / old, (0, 0), follow_symlinks=False)
    monkeypatch.setattr(tempfile, "tempdir", str(temp))

    pool = _make_pool(settings, db)
    await pool.start()
    await pool.stop()

    assert sorted(str(path.relative_to(temp)) for path in temp.rglob("*")) == [
        "skc-bot-mcp-file",
        "skc-bot-mcp-link",
        "skc-bot-mcp-second-bot",
        "skc-bot-mcp-second-bot/mcp.json",
        "unrelated",
        "unrelated/mcp.json",
    ]


@pytest.mark.asyncio
async def test_run_event_reaps_slot_before_release(
    settings: Settings, db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    slot_pool = SlotPool([2001])
    pool = WorkerPool(
        settings=settings,
        db=db,
        github=_StubGitHub(),  # type: ignore[arg-type]
        sandbox=_StubSandbox(),  # type: ignore[arg-type]
        git_transport=_StubGitTransport(),  # type: ignore[arg-type]
        slot_pool=slot_pool,
    )
    db.record_event(
        delivery_id="d-slot",
        event_type="issues",
        repo="octo/widget",
        issue_key="octo/widget#1",
        payload={"action": "opened"},
        state="running",
    )
    order: list[tuple[str, int | None]] = []
    monkeypatch.setattr("skc_bot.queue._reap_slot", lambda uid: order.append(("reap", uid)))
    release = slot_pool.release

    def record_release(slot_uid: int | None) -> None:
        order.append(("release", slot_uid))
        release(slot_uid)

    monkeypatch.setattr(slot_pool, "release", record_release)

    async def fake_dispatch(self: WorkerPool, r: EventRow, *, slot_uid: int | None = None) -> None:
        assert r.delivery_id == "d-slot"
        assert slot_uid == 2001

    monkeypatch.setattr(WorkerPool, "_dispatch", fake_dispatch)

    await pool._run_event(_row("d-slot"))  # noqa: SLF001

    stored = db.get_event("d-slot")
    assert stored is not None
    assert stored.state == "done"
    assert order == [("reap", 2001), ("release", 2001)]
