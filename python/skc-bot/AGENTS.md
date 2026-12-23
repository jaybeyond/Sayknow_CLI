# Repository Guidelines

## Project Overview

`skc-bot` is a self-hosted GitHub triage-and-fix bot that runs [`skc`](https://github.com/jaybeyond/Sayknow_CLI) as a subprocess. On every issue opened in an allowlisted repository it classifies the issue, applies labels, then branches into one of: reproduce → fix → PR (`bug` / `documentation`), single-comment answer (`question`), single thoughtful comment (`enhancement` / `proposal`), or brief comment (`invalid` / `duplicate`). Follow-up comments and PR review comments resume the same skc session so the agent keeps its prior reasoning. If the orchestrator restarts mid-task, the dispatcher resumes the same session via `skc --continue` from the per-issue `session_dir`, so an interrupted task re-enters its prior reasoning instead of restarting from scratch. The orchestrator runs as a single FastAPI process inside Docker with SQLite-backed durable event state.

## Architecture & Data Flow

Webhook → durable queue → async dispatcher → per-issue git worktree → skc subprocess + host tools.

1. `POST /webhook/github` — HMAC-SHA256 verified against `GITHUB_WEBHOOK_SECRET` (`server.py` + `github_events.verify_signature`). Bad signature returns `401`.
2. `github_events.route()` decides one of `triage_issue` / `handle_comment` / `handle_pr_conversation` / `handle_review` / `cleanup_workspace` / `skip`. Bot-authored events (`*[bot]`, `user.type == "Bot"`, configured `bot_login`) and non-allowlisted repos are dropped here.
3. `db.record_event()` inserts the event with `INSERT OR IGNORE` on `X-GitHub-Delivery` (dedup). Endpoint returns `202`.
4. `queue.WorkerPool._dispatch_loop` atomically claims `state='queued'` rows under `BEGIN IMMEDIATE`, guarded by an in-process `_inflight` set keyed by `(owner, repo, number)` to serialize per-issue work. Cap: `SKC_BOT_MAX_CONCURRENCY` (default 8).
5. `sandbox.SandboxManager.ensure_workspace()` produces a worktree at `/data/workspaces/<owner>__<repo>__<n>/repo` on a deterministic branch `farm/<8hex>/<slug>`, backed by a shared `--filter=blob:none` clone pool. Credentialed remote URL and git identity are reset every time.
6. `tasks.*` dispatchers build `TaskInputs` and call `worker.run_task()` which spawns `skc --print --mode json` with `cwd=worktree`, persistent `session_dir`, and a randomly-picked model from `SKC_BOT_MODEL` (CSV pool). When `<session_dir>/*.jsonl` already exists the worker passes `--continue`, so both follow-up events and crash-restarted events resume the same session.
7. Inside the subprocess the agent uses **built-in skc tools** (read/edit/write/bash/lsp, scoped to the worktree) and **host tools** from `host_tools.py` (the only surface allowed to mutate GitHub or write audit rows). `agent_client.py` serves the host tools over MCP on 127.0.0.1, with a token that only the task's slot can read, so the agent sees them as `mcp__bot_<name>`.
8. Success → event `state='done'`. Exception → `state='failed'` with a credential-redacted traceback in `events.last_error`. The `_inflight` slot is released either way.

## Key Directories

- `src/` — package (see "Important Files").
- `src/prompts/` — Mustache-style `{{var}}` templates loaded by `persona.py` via `@cache` and `importlib.resources`. Shipped as package data (`pyproject.toml` `package-data`).
- `tests/` — pytest suite. `test_worker_smoke.py` is gated on `SKC_BOT_INTEGRATION=1`.
- `data/` — runtime state (sqlite + WAL, `workspaces/`, `logs/`). Never committed.
- `/Dockerfile` (pi root) — produces `sayknow-cli/skc:dev` (pi runtime image: python + bun + skc-natives + `/usr/local/bin/skc` shim + the full pi source under `/pi`). Stages: `natives-builder` → `pi-base` → `pi-dev` → `pi-runtime` (default). Built via `bun run skc:image`. SkcBot's image extends `pi-base` via `FROM ${SKC_BASE}` in `/Dockerfile.skc-bot`.

## Development Commands

Task runner is `bun` against the **monorepo root** `package.json`. skc-bot itself no longer ships a `package.json`; every recipe lives at the root under the `skc-bot:*` namespace. Local venv (no docker): `bun run skc-bot:install` runs `pip install -e python/skc-rpc -e 'python/skc-bot[dev]'`. From there:

```
bun run test:py                   # pytest -x python/skc-rpc/tests python/skc-bot/tests
bun run skc-bot:test:integration   # SKC_BOT_INTEGRATION=1, requires skc on PATH
bun run skc-bot:serve              # python -m skc_bot serve on the host
```

Docker inner loop:

```
bun run skc:image                 # build sayknow-cli/skc:dev (one-time / on pi change)
bun run skc:run                   # docker run -it sayknow-cli/skc:dev (smoke-test the shim)
bun run skc-bot:build              # skc:image (if pi changed) + docker compose build
bun run skc-bot:dev                # build + up -d + follow logs
bun run skc-bot:up / skc-bot:down / skc-bot:restart / skc-bot:logs
bun run skc-bot:rebuild            # docker compose build --no-cache
bun run skc-bot:reset              # `down -v` + drop the pi image
```

Frontend (Vite + SolidJS, in `web/` — still a bun workspace):

```
bun run skc-bot:web:dev            # vite dev server with proxy to :8080
bun run skc-bot:web:build          # produce src/static/ bundle
bun --cwd=python/skc-bot/web run typecheck   # tsc --noEmit
```

In-container CLI (`skc-bot` console script → `skc_bot.cli:main`): no root aliases — invoke directly:

```
docker compose --project-directory python/skc-bot exec skc-bot skc-bot triage owner/repo#N
docker compose --project-directory python/skc-bot exec skc-bot skc-bot replay <delivery_id>
docker compose --project-directory python/skc-bot exec skc-bot skc-bot status
docker compose --project-directory python/skc-bot exec skc-bot skc-bot cleanup owner/repo#N
```

HTTP / sqlite / webhook inspection is unaliased — use `curl http://localhost:6543/{healthz,readyz,events,issues}` (compose; a bare `skc-bot serve` listens on `SKC_BOT_BIND_PORT`, and `/events` and `/issues` need `X-Skc-Bot-Replay-Token` once `SKC_BOT_REPLAY_TOKEN` is set) and `docker compose --project-directory python/skc-bot exec skc-bot sqlite3 /data/skc_bot.sqlite` directly.

Lint + format: TypeScript via Biome (config in `biome.json`), Python via Ruff (config in `pyproject.toml`). Root recipes cover both languages — `bun run lint` / `bun run fix` apply to the whole monorepo including skc-bot. `bun run lint:py` / `bun run fix:py` scope to Python only.

## Code Conventions & Common Patterns

- **Python ≥3.11**, container is 3.12-slim. `from __future__ import annotations` is the norm; type hints are mandatory on public functions.
- **Records**: prefer `@dataclass(slots=True, frozen=True)` for immutable value types (see `github_client.IssueInfo`, `sandbox.Workspace`, `db.EventRow`).
- **Async style**: FastAPI handlers and `queue.WorkerPool` are async. `worker.run_task` is **synchronous** and runs in a worker thread because `AgentClient` is blocking — keep it that way; don't try to async it. CLI commands wrap with `asyncio.run`.
- **Config**: `pydantic-settings` `Settings` in `config.py` with `SKC_BOT_*` env prefix (e.g. `SKC_BOT_MAX_CONCURRENCY`, `SKC_BOT_REPO_ALLOWLIST`). Access only via `get_settings()` (`@cache` singleton). Tests must call `reset_settings_cache()` after mutating env.
- **Dependency injection**: pass `Settings`, `Database`, `GitHubClient`, `SandboxManager` explicitly into `create_app()`, `WorkerPool`, and `ToolBindings`. No module-level globals other than the singleton accessors (`get_settings`, `get_database`).
- **State**: SQLite (`db.Database`) is the source of truth for `events`, `issues`, `tool_calls`. Thread-safe via an internal `_lock`; `BEGIN IMMEDIATE` for claim contention. In-memory state is only the `_inflight` set in `WorkerPool`.
- **Error handling**: custom exception types (`GitHubError` with `retry_after`, `GitCommandError`, `InvalidIssueRef`, `RpcCommandError`). `sandbox.redact_credentials()` strips `user:pass@` from any URL before it lands in logs, audit rows, or exception messages. **Never** include credentialed URLs in error strings.
- **Logging**: structured JSON via `logging_config.JsonFormatter`. Use `logger.info("event", extra={...})`; do not collide with `_RESERVED` keys. Configure once via `configure_logging()`.
- **Host tools** (`host_tools.py`): every tool is built from a per-task `ToolBindings` closure and audits through `_audit()` into `tool_calls`. Audit only ever sees agent-supplied args, never internal credentials. New tools follow the same pattern: validate args → call `GitHubClient` / `SandboxManager` → return structured dict → audit.
- **Naming**: snake_case for everything Python; module names singular nouns; test files `test_<module>.py`; test functions `test_<action>_<condition>`.
- **Prompts**: edit `src/prompts/*.md`. Variables use `{{path.to.field}}`; resolution is `persona._lookup`. The package install includes them as data files — adding a new prompt requires no other registration.

## Important Files

- `src/server.py` — FastAPI app, `/webhook/github`, `/healthz`, `/readyz`, `/events`, `/issues`, manual triage/replay endpoints, dashboard at `/`.
- `src/queue.py` — `WorkerPool` dispatcher and `_inflight` serialization.
- `src/tasks.py` — the five task entry points the dispatcher calls.
- `src/worker.py` — synchronous task driver, prompt assembly via `persona`.
- `src/agent_client.py` — runs one `skc` process per prompt, serves the host tools to it, reads its JSON events.
- `src/host_tools.py` — agent's GitHub surface; tool list: `classify_issue`, `set_issue_labels`, `gh_post_comment`, `repro_record`, `gh_push_branch`, `gh_open_pr`, `gh_request_review`, `mark_unable_to_reproduce`, `abort_task`, `fetch_issue_thread`.
- `src/sandbox.py` — clone pool + worktree lifecycle, `GitCommandError`, credential redaction.
- `src/github_client.py` — typed httpx client; parses webhook payloads into `IssueInfo` / `CommentInfo` / `PullRequestInfo`.
- `src/github_events.py` — routing and HMAC verification.
- `src/db.py` — sqlite schema and DAOs (`record_event`, `claim_next_event`, `upsert_issue`, `log_tool_call`).
- `src/config.py` — `Settings` model and `get_settings()`.
- `src/cli.py` — Click CLI (`serve`, `triage`, `replay`, `status`, `cleanup`).
- `src/dashboard.py` — single-page HTML dashboard served from `/`.
- `pyproject.toml` — packaging + pytest config (`asyncio_mode = "auto"`, `testpaths = ["tests"]`).
- `/Dockerfile.skc-bot` (pi root) — skc-bot's image. `FROM ${SKC_BASE}` (default `sayknow-cli/skc:dev`), adds the SolidJS dashboard bundle, the in-repo `skc_rpc` package (host-tool types only), the skc-bot Python package, and the `skc-bot-entrypoint` shim. Tini entrypoint, exposes `8080`, `VOLUME /data`. The toolchain (python + bun + skc-natives + `skc` shim) comes from `pi-base` — no duplication in this file.
- `docker-compose.yml` — `build.args.SKC_BASE`, mounts only `$SKC_ROOT/packages` and `$SKC_ROOT/node_modules` read-only under `/work/skc` (the agent can read every mount, so nothing that can hold a secret belongs there), the `skc_bot_data` volume at `/data`, `~/.skc/agent/models.container.yml:ro` (mapped to `models.yml` inside the container — kept separate from the host's `~/.skc/agent/models.yml` so the host skc doesn't pick up gateway routing intended only for the container), `extra_hosts: llm-gateway.internal:host-gateway`.
- `entrypoint.sh` — refuses to start if a `.env*` file is within the agent's reach, validates `SKC_ROOT`, creates `/data/{workspaces,logs}` + build caches.
- `.env.example` — authoritative list of required runtime env vars.
- `README.md` — full architecture + operational reference. Authoritative for end-to-end flow, host-tool spec, security posture, and configuration reference.

## Runtime/Tooling Preferences

- **Python**: 3.11+ source target, 3.12 in container. Setuptools src layout (`pyproject.toml` `[tool.setuptools] package-dir = { "" = "src" }`).
- **Package manager**: `pip` only. No poetry / uv / pdm files; don't introduce one.
- **Task runner**: `bun` (root `package.json` `scripts`). Always reach for an existing `bun run` recipe before invoking `docker compose` or `pytest` directly.
- **Container runtime**: Docker Compose v2. The image embeds Bun 1.3.14 + a rustup launcher and exposes `skc` via a `/usr/local/bin/skc` shim; `SKC_BOT_SKC_COMMAND=skc` should not need changing.
- **Required env** (set in `.env`, see `.env.example`): `GITHUB_WEBHOOK_SECRET`, `SKC_BOT_BOT_LOGIN`, `SKC_BOT_GIT_AUTHOR_NAME`, `SKC_BOT_GIT_AUTHOR_EMAIL`, `SKC_BOT_REPO_ALLOWLIST`, plus model knobs (`SKC_BOT_MODEL`, `SKC_BOT_THINKING`, optional `SKC_BOT_PROVIDER`) and rate-limit / concurrency / timeout overrides. **GitHub auth goes through gh-proxy only**: set `SKC_BOT_GH_PROXY_URL` + `SKC_BOT_GH_PROXY_HMAC_KEY`. `GITHUB_TOKEN` is for the gh-proxy process alone; `_require_proxy_mode` stops `serve` and `triage` when they see it, and `Settings._validate_proxy_or_pat` rejects a `.env` that sets both.
- **SKC_ROOT resolution**: skc-bot lives inside the sayknow-cli monorepo at `python/skc-bot/`. `bun run skc:image` builds the parent monorepo (`../..`) as its docker build context to produce `sayknow-cli/skc:dev`; `docker-compose.yml` extends that image via `SKC_BASE` and mounts the same checkout's `packages/` and `node_modules/` read-only under `/work/skc`, so the `skc` shim runs live source. Override `SKC_ROOT` only when pointing the build/mount at a different sayknow-cli checkout. Inside the container the path is always `/work/skc`. Build invalidation stays bounded: Python-only edits in skc-bot never trigger a natives recompile.
- **Forbidden**: no docker-in-docker, no extra service containers, no new background workers outside `WorkerPool`. The container itself is the isolation boundary; per-issue isolation is the git worktree.

## Testing & QA

- **Framework**: `pytest` with `asyncio_mode = "auto"` (`pyproject.toml`). HTTP mocking with `httpx.MockTransport`; `respx` is available but only `MockTransport` is used in-tree — match that style.
- **Fixtures** (`tests/conftest.py`):
  - `env` — `monkeypatch`-sets all required `SKC_BOT_*` env vars and calls `reset_settings_cache()` before/after.
  - `settings` — invokes `ensure_paths()` for sqlite/workspace dirs.
  - `db` — isolated `tmp_path/test.sqlite` `Database`; tests must `database.close()` in teardown when bypassing this.
- **Isolation rules**: any test mutating env via `monkeypatch.setenv` MUST also call `reset_settings_cache()` to invalidate the `@cache`d `get_settings()`.
- **Async tests**: `test_github_client.py` and `test_host_tools.py` spin custom event loops in background threads to bridge sync-style tests with async client code. Prefer `pytest-asyncio` `auto` mode (`async def test_*`) for new tests; only fall back to the loop helpers if matching the surrounding file's style.
- **Mocking**: never patch internals; inject test doubles via `httpx.MockTransport` for HTTP and via the `db` / `tmp_path` fixtures for storage. Sandbox tests use a real local bare repo as the upstream.
- **Integration**: `tests/test_worker_smoke.py` is gated by `SKC_BOT_INTEGRATION=1` (uses `pytestmark.skipif`) and needs `skc` on `PATH`. Don't enable it in default `bun run test:py`.
- **Coverage expectation**: ~80 unit tests currently. New code with a control-flow branch needs a test covering it; new host tools need at minimum a happy path + one validation-failure path mirroring `test_host_tools.py`. Test logical behavior (assertions on observable effects in DB / HTTP requests), not literal strings or default config values.
