# skc-bot

Self-hosted GitHub triage bot. Runs [`skc`](https://github.com/jaybeyond/Sayknow_CLI)
as a subprocess against a per-issue git worktree, then writes back to GitHub
through a sidecar that holds the PAT.

On `issues.opened` in an allowlisted repo it classifies the issue, labels it,
and branches:

- `bug` / `documentation` → reproduce, fix on a fresh branch, open a PR whose
  body has `## Repro` / `## Cause` / `## Fix` / `## Verification` and
  `Fixes #N`.
- `question` → one comment, suffixed with a 👎-to-keep-open prompt; if the
  issue author doesn't react 👎 within `SKC_BOT_QUESTION_AUTOCLOSE_HOURS`
  (default 4), the issue auto-closes as `state_reason=completed`. A follow-up
  comment or external close cancels the schedule synchronously.
- `enhancement` / `proposal` → one comment, no PR.
- `invalid` / `duplicate` → one brief comment.

Follow-up issue comments and PR review comments resume the same skc session
(`--continue` against the persisted JSONL transcript). On orchestrator
restart, in-flight events are re-queued and resume the same way.

## Architecture

Two containers, one trust boundary:

- **skc-bot** — FastAPI + sqlite event queue + `WorkerPool` running `skc` in
  per-issue worktrees under `/data/workspaces/`. Holds the HMAC key, never
  the PAT.
- **gh-proxy** — sibling on an `internal: true` network. Holds `GITHUB_TOKEN`,
  verifies HMAC-signed requests from skc_bot, executes REST calls and `git`
  clone, fetch and push. Talks only to `api.github.com` and `github.com`.

Flow: webhook → HMAC verify → `github_events.route` → sqlite `events`
(dedup on `X-GitHub-Delivery`) → `WorkerPool` claims under
`BEGIN IMMEDIATE` with an in-process `_inflight` set per `(owner, repo, n)`
→ `sandbox.ensure_workspace` produces a worktree on `farm/<8hex>/<slug>`
→ `worker.run_task` spawns `skc --print --mode json` with `cwd=worktree`,
persistent `session_dir`, model randomly drawn from `SKC_BOT_MODEL` (CSV).

The agent uses skc's built-in tools (`read`/`edit`/`bash`/`lsp`, scoped to
the worktree) plus the host tools in `src/host_tools.py` — the
exclusive surface for GitHub writes. They reach the agent as
`mcp__bot_<name>`. In the container the bot sets `mcp.codeMode: false` for
this; when you run it without one, set that in `~/.skc/agent/config.yml`. Every host-tool invocation is audited
into the `tool_calls` table with credential-redacted args and results.

## Setup

Requires Docker Compose v2 and a LiteLLM-style proxy on the host that your
`~/.skc/agent/models.container.yml` points at (mounted into the container as `models.yml`; kept under a separate filename on the host so the host skc doesn't route through the gateway). skc-bot lives inside the sayknow-cli
monorepo at `python/skc-bot/`. The docker build context is the parent monorepo
(`../..`), and its `packages/` and `node_modules/` are mounted read-only under
`/work/skc`; run `bun install` there first. Nothing else from the checkout is
mounted, because the agent can read every mount. Override `SKC_ROOT` only if
you want a different sayknow-cli checkout backing the build and runtime.

Bot account needs **Write** on every repo in `SKC_BOT_REPO_ALLOWLIST`. A
fine-grained PAT with Contents / Issues / Pull requests RW + Metadata R is
enough.

```bash
cp .env.example .env
$EDITOR .env
openssl rand -hex 32              # SKC_BOT_GH_PROXY_HMAC_KEY
openssl rand -hex 32              # GITHUB_WEBHOOK_SECRET

bun run skc:image                 # build sayknow-cli/skc:dev (one-time / on pi change)
bun run skc-bot:build && bun run skc-bot:up
curl -fsS http://localhost:6543/healthz
```

The bot reaches GitHub only through gh-proxy; the orchestrator refuses to
start if it sees `GITHUB_TOKEN`. To run it without compose, start both
processes with the same `SKC_BOT_GH_PROXY_HMAC_KEY` and
`SKC_BOT_WORKSPACE_ROOT`: `python -m skc_bot.proxy serve` with `GITHUB_TOKEN`
and `SKC_BOT_GH_PROXY_BIND_HOST=127.0.0.1`, and `skc-bot serve` with
`SKC_BOT_GH_PROXY_URL=http://127.0.0.1:8081`. Both also read `.env` in their
working directory, so keep `GITHUB_TOKEN` out of the orchestrator's.

Build invalidation is bounded: editing skc-bot Python touches only the
runtime layer; editing pi source rebuilds `sayknow-cli/skc:dev`, which
skc-bot's `Dockerfile.skc-bot` extends via `FROM ${SKC_BASE}`.

### Public URL

skc-bot does not ship a tunnel. Cloudflare, smee, ngrok are all fine. The
recommended ingress rule restricts the public hostname to
`/webhook/github` exactly; `/healthz`, `/events`, `/issues`, `/replay`
stay localhost-only.

Compose publishes the port on `127.0.0.1:6543`, so run the tunnel or reverse
proxy on the same host. To accept connections from other machines, set
`SKC_BOT_PUBLISH_HOST=0.0.0.0` in `.env` and also set `SKC_BOT_REPLAY_TOKEN`.

The dashboard data endpoints (`/events`, `/issues`, `/api/status`,
`/api/logs`) follow one rule:

- With `SKC_BOT_REPLAY_TOKEN` set, they need that token. The dashboard asks
  for it once per browser session.
- Without a token, they answer `403` unless the server is loopback-only by
  configuration (`SKC_BOT_PUBLISH_HOST` under compose, `SKC_BOT_BIND_HOST` for
  a bare `skc-bot serve`) and is opened as `localhost` or `127.0.0.1`.

The agent subprocess shares the container's loopback interface, so without a
token it can read these endpoints too. Set the token when the bot handles
private repositories. `/webhook/github`, `/healthz` and `/readyz` never need
the token.

### GitHub webhook

In *Settings → Webhooks*: payload URL `https://…/webhook/github`, content
type `application/json`, secret = `GITHUB_WEBHOOK_SECRET`, events =
*Issues, Issue comments, Pull requests, Pull request reviews, Pull
request review comments*. GitHub's `ping` should produce
`POST /webhook/github 202` within a second.

### Configuration

See `.env.example` for the authoritative variable list. The shipped
`docker-compose.yml` uses per-service `environment:` allowlists rather
than `env_file:`, so `GITHUB_TOKEN` only reaches the gh-proxy container.

## CLI

The container entrypoint is `python -m skc_bot serve`. Other commands run
inside the running container:

```bash
docker compose exec skc-bot skc-bot triage  owner/repo#123   # synthesize an issues.opened and wait
docker compose exec skc-bot skc-bot replay  <delivery_id>    # re-enqueue a stored event and wait
docker compose exec skc-bot skc-bot status                   # dump issues table
docker compose exec skc-bot skc-bot cleanup owner/repo#123   # force workspace removal, state=abandoned
```

`bun run skc-bot:…` shortcuts in the root `package.json` cover the common
lifecycle commands (`skc-bot:dev`, `skc-bot:build`, `skc-bot:up`, `skc-bot:down`,
`skc-bot:logs`, `skc-bot:restart`, `skc-bot:reset`).

## Tests

```bash
pytest -x tests/                              # unit suite, no network
SKC_BOT_INTEGRATION=1 pytest -x tests/test_worker_smoke.py
```

The integration test spawns a real `skc` against an
`httpx.MockTransport` GitHub and a local bare repo, so it needs `skc` on
`PATH`. `bun run test:py` runs the unit suite.

## Security posture

- `GITHUB_TOKEN` lives only in the gh-proxy container. The orchestrator
  refuses to start if it sees `GITHUB_TOKEN` in its own environment, or if
  any `.env*` file other than `.env.example` is readable inside its container.
- Orchestrator → gh-proxy is HMAC-SHA256 signed with a ±30s skew window
  and constant-time compare.
- Git commands that carry the token run only in gh-proxy and only against
  `https://github.com/<owner>/<repo>.git`, never the repository's own
  `origin`. The token is a header limited to `github.com`, passed through a
  per-process env var. The agent can write the git config and hooks of the
  clone pool and of its worktree, so these commands use a private git
  directory with its own config and no hooks.
- Git commands that could run a program named in the agent's repository
  config run as the agent's uid.
- gh-proxy has no host port. The `skc_bot_internal` network is
  `internal: true` (no ingress, no egress); gh-proxy joins `default`
  only to reach GitHub.
- The agent, `git` and the repository's own scripts start without the
  secrets in `config.SECRET_ENV_KEYS` (`GITHUB_TOKEN`,
  `SKC_BOT_GH_PROXY_HMAC_KEY` and friends).
- Webhook signatures: bad sig → `401` (so GitHub stops retrying), never
  `5xx`. Bodies above GitHub's 25 MB limit → `413`.
- `git` errors flow through `git_ops.GitCommandError` which redacts
  `https://user:pw@host` to `https://***@host` from argv, stdout, stderr
  before raising. `host_tools._audit` only records agent-supplied args.
- Pre-push gates (`gh_push_branch`): branch matches the workspace
  branch, working tree clean, every commit on
  `origin/<default>..HEAD` carries `SKC_BOT_GIT_AUTHOR_NAME` +
  `SKC_BOT_GIT_AUTHOR_EMAIL`.
- Pre-PR gates (`gh_open_pr`): when the repo defines them, `bun run fix`
  runs first (any diff auto-committed as `style: bun run fix`) and then
  `bun check`. A failing `bun check` returns to the agent as
  `RpcCommandError` for iteration.
- `gh_open_pr` validates `## Repro` / `## Cause` / `## Fix` /
  `## Verification` headers and a `Fixes`/`Closes`/`Resolves #N`
  reference before opening.

## Operational notes

- **One PR per issue.** Follow-up events push amendments to the same
  `farm/<hex>/<slug>` branch.
- **No PR without a recorded repro.** Persona prompt requires
  `repro_record`; `mark_unable_to_reproduce` closes the loop when
  reproduction genuinely fails.
- **Crash recovery.** On startup, `db.reset_stuck_running()` flips
  `running` rows back to `queued`. Existing `<session_dir>/*.jsonl`
  triggers `--continue`. Drain bounded by
  `SKC_BOT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS` (25s) +
  `SKC_BOT_SHUTDOWN_KILL_TIMEOUT_SECONDS` (5s); compose
  `stop_grace_period: 30s` covers both.
- **Logs.** Structured JSON on stdout, rotated to
  `/data/logs/skc_bot.log.jsonl`.
- **Retention.** Finished events and tool calls are deleted after
  `SKC_BOT_RETENTION_DAYS` (30; `0` keeps them forever). Issues, queued and
  running events stay. The database file does not shrink; SQLite reuses the
  space.
- **Inspection** (localhost or token, see [Public URL](#public-url)):
  `GET /events?limit=N`, `GET /issues?limit=N` (N is capped at 500),
  `GET /healthz`, `GET /readyz`, and the dashboard at `/`.

## Troubleshooting

| Symptom | Check |
|---|---|
| `403 dashboard data is localhost-only without a token` | Set `SKC_BOT_REPLAY_TOKEN`, or keep `SKC_BOT_PUBLISH_HOST` / `SKC_BOT_BIND_HOST` on `127.0.0.1` and open `http://localhost:6543`. |
| `refusing to start: the agent could read the secrets in:` | The files it lists are inside the container, where the agent can read them. Under `/work/skc`: move them out of the checkout, for example `packages/telegram-remote/.env`. Under `/pi`: the base image was built with them inside, so rebuild it with `bun run skc:image`, and rotate the secrets if that image was ever pushed or shared. |
| `401 invalid signature` | `GITHUB_WEBHOOK_SECRET` mismatch with the repo webhook config. |
| `bind source path does not exist` for `packages` or `node_modules` | Run `docker compose` from `python/skc-bot/` so `SKC_ROOT` defaults to `../..`, or export `SKC_ROOT` to a valid sayknow-cli checkout, and run `bun install` in it. |
| Container exits with `SKC_ROOT … does not look like a pi checkout` | `packages/coding-agent` is missing from the checkout that `SKC_ROOT` points at. |
| `git timed out after …s` | A clone, fetch or push hit the limit. Raise `SKC_BOT_GH_PROXY_GIT_TIMEOUT_SECONDS` in `.env` and run `bun run skc-bot:up` again. |
| `git push: Authentication required` | Bot PAT lacks push, or `SKC_BOT_BOT_LOGIN` ≠ PAT's account. |
| `refusing to push: commit author identity mismatch` | Some commit not authored as `SKC_BOT_GIT_AUTHOR_*`. The error lists the offending shas; `git commit --amend --reset-author --no-edit`. |
| `refusing to push: working tree is dirty` | Uncommitted agent edits. Or just call `gh_open_pr`, which auto-commits `bun run fix` output. |
| `bun check failed before PR creation` | Fix the reported failure and retry `gh_open_pr`. |
| `Failed to load skc_natives` | Wrong arch / missing native. `bun run skc:image` then `bun run skc-bot:build`. |
| `No API key found for <provider>` | `~/.skc/agent/models.container.yml` mount missing or provider id mismatch with `SKC_BOT_MODEL`. |

## Layout

```
src/
  server.py          FastAPI app, /webhook/github, /events, /issues, /replay, dashboard at /
  github_events.py   verify_signature + route()
  queue.py           WorkerPool, dispatch loop, per-issue _inflight serialization
  tasks.py           triage_issue, handle_comment, handle_pr_conversation, handle_review, cleanup_workspace
  worker.py          synchronous task driver, prompt assembly, env scrubbing
  agent_client.py    runs skc and serves the host tools to it over local MCP
  host_tools.py      classify_issue, set_issue_labels, gh_post_comment, repro_record,
                     gh_push_branch, gh_open_pr, gh_request_review,
                     mark_unable_to_reproduce, abort_task, fetch_issue_thread
  sandbox.py         clone pool + worktree lifecycle
  github_client.py   typed httpx client; webhook payload parsing
  proxy_client.py    GitHubProxyClient + HMAC signer
  db.py              sqlite schema + DAOs
  config.py          pydantic Settings; rejects a PAT next to the gh-proxy settings
  cli.py             serve / triage / replay / status / cleanup
  prompts/           system_append.md + per-task kickoff templates
tests/               pytest unit suite + one SKC_BOT_INTEGRATION=1 smoke test
web/                 vite + solid dashboard, built into src/static/
```

## License

MIT.
