"""Checks on the files that define the container boundary. None of them starts Docker."""

from __future__ import annotations

import json
import re
import subprocess
import tomllib
from pathlib import Path
from typing import Any

import pytest
import yaml

from skc_bot.config import is_loopback_host

BOT_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = BOT_ROOT.parents[1]


def _compose(**env: str) -> dict[str, Any]:
    """docker-compose.yml with `${VAR}`, `${VAR:-default}` and `${VAR:?error}` filled in."""

    def fill(match: re.Match[str]) -> str:
        return env.get(match["name"]) or (match["value"] if match["op"] == ":-" else "test-value")

    text = (BOT_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    return yaml.safe_load(re.sub(r"\$\{(?P<name>\w+)(?:(?P<op>:[-?])(?P<value>[^}]*))?\}", fill, text))


@pytest.mark.parametrize(("override", "loopback"), [({}, True), ({"SKC_BOT_PUBLISH_HOST": "0.0.0.0"}, False)])
def test_compose_publishes_on_loopback_and_tells_the_server(override: dict[str, str], loopback: bool) -> None:
    services = _compose(**override)["services"]
    (port,) = services["skc-bot"]["ports"]
    host, _, _ = port.rsplit(":", 2)
    assert is_loopback_host(host) is loopback
    # The server decides about token-less dashboard access from this value.
    assert services["skc-bot"]["environment"]["SKC_BOT_CONTAINER_PUBLISH_HOST"] == host
    assert "ports" not in services["gh-proxy"]


def test_compose_gives_both_containers_the_same_git_limit() -> None:
    # The orchestrator waits longer than gh-proxy lets git run, so it has to know the limit.
    services = _compose(SKC_BOT_GH_PROXY_GIT_TIMEOUT_SECONDS="600")["services"]
    limits = [services[name]["environment"]["SKC_BOT_GH_PROXY_GIT_TIMEOUT_SECONDS"] for name in ("skc-bot", "gh-proxy")]
    assert limits == [600, 600]


def test_compose_keeps_the_pat_away_from_the_agent_container() -> None:
    bot = _compose()["services"]["skc-bot"]
    assert "GITHUB_TOKEN" not in bot["environment"]
    assert "env_file" not in bot
    # The agent can read every mount, and the checkout can hold secrets outside these two.
    checkout = [volume for volume in bot["volumes"] if isinstance(volume, dict)]
    assert {volume["target"] for volume in checkout} == {"/work/skc/packages", "/work/skc/node_modules"}
    assert all(volume["read_only"] and not volume["bind"]["create_host_path"] for volume in checkout)
    assert not [volume for volume in bot["volumes"] if isinstance(volume, str) and "/work/skc" in volume]


@pytest.mark.parametrize("name", ["Dockerfile.dockerignore", "Dockerfile.skc-bot.dockerignore"])
def test_images_exclude_nested_env_files(name: str) -> None:
    patterns = (REPO_ROOT / name).read_text(encoding="utf-8").split()
    # A bare `.env` only matches the file at the root of the build context, and not `.env.local`.
    assert "**/.env*" in patterns
    assert not [pattern for pattern in patterns if pattern.startswith("!")]


@pytest.mark.parametrize(
    ("env_file", "refused"),
    [
        (".env", True),
        ("packages/telegram-remote/.env", True),
        ("packages/telegram-remote/.env.local", True),
        ("packages/telegram-remote/.env.example", False),
        ("node_modules/some-dependency/.env", False),
    ],
)
def test_entrypoint_refuses_to_start_with_an_env_file_in_reach(tmp_path: Path, env_file: str, refused: bool) -> None:
    path = tmp_path / env_file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("GITHUB_TOKEN=\n", encoding="utf-8")
    # Only the part before the entrypoint creates users, so this is safe to run as root.
    guard, creates_users, _ = (BOT_ROOT / "entrypoint.sh").read_text(encoding="utf-8").partition("\n/usr/sbin/groupadd")
    assert creates_users
    proc = subprocess.run(
        ["bash", "-c", guard, "entrypoint.sh", "python", "-m", "skc_bot", "serve"],
        env={"PATH": "/usr/bin:/bin", "SKC_ROOT": str(tmp_path)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == (1 if refused else 0), proc.stderr
    assert (str(path) in proc.stderr) is refused


def test_dashboard_stage_has_the_patches_bun_install_asks_for() -> None:
    before_install = (REPO_ROOT / "Dockerfile.skc-bot").read_text(encoding="utf-8").split("RUN bun install")[0]
    patches = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))["patchedDependencies"]
    assert {Path(patch).parent.as_posix() for patch in patches.values()} == {"patches"}
    assert "\nCOPY patches/ ./patches/\n" in before_install


def test_image_installs_in_repo_dependencies() -> None:
    """pip runs with --no-deps, so a package that is not on PyPI must be copied and installed explicitly."""
    pyproject = tomllib.loads((BOT_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    dockerfile = (REPO_ROOT / "Dockerfile.skc-bot").read_text(encoding="utf-8")
    install = re.search(r"--no-deps (.*)", dockerfile)
    assert install is not None
    for name in pyproject["tool"]["uv"]["sources"]:
        assert f"COPY python/{name}/ ./{name}/" in dockerfile
        assert f"./{name}" in install[1].split()
