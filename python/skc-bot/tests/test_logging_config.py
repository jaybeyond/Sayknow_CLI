from __future__ import annotations

import logging

from skc_bot.logging_config import PrettyFormatter


def test_pretty_lines_drop_the_package_prefix() -> None:
    record = logging.LogRecord("skc_bot.queue", logging.INFO, __file__, 1, "hello", None, None)
    line = PrettyFormatter().format(record)
    assert "queue" in line
    assert "skc_bot" not in line
