---
name: octo
description: Octo coordinated multi-worker execution in tmux

source: "forked from upstream octo skill and rebranded for SKC"
---

# Octo: Coordinated Execution

## Purpose & Principles

Octo is the tmux-based multi-worker execution mode for SKC. It starts real SKC worker CLI sessions by splitting the current tmux leader window and coordinates them through `.skc/_session-{sessionid}/state/octo/...` files and the `skc octo api` interface.

This skill is operationally sensitive. Treat it as an operator workflow, not a generic prompt pattern. In SKC App or plain outside-tmux sessions, do not present `skc octo` as directly available; launch SKC CLI from shell first, or stay on the nearest app-safe surface until the user explicitly wants the tmux runtime.

- Use **SKC native subagents** for bounded, in-session parallelism where one leader thread can fan out a few independent subtasks and wait for them directly.
- Use **`skc octo`** when you need durable visible tmux workers, shared task state, worker mailbox files, worktrees, explicit lifecycle control, or long-running execution that must survive beyond one local reasoning burst.
- Native subagents can complement octo execution, but they do **not** replace the tmux octo runtime's stateful coordination contract.

Use the shared workflow guidance pattern: outcome-first framing, concise visible updates for multi-step work, local overrides for the active workflow branch, validation proportional to risk, explicit stop rules, and automatic continuation for safe reversible steps. Ask only for material, destructive, credentialed, external-production, or preference-dependent branches.

## Corrupt current-session state recovery

When octo detects its own current-session state is corrupt, tampered, unreadable, or stale on resume, run `skc state clear --force --mode octo` before reseeding or restarting. Scope the clear to the current session via `--session-id`, the command payload, or `SKC_SESSION_ID`; it clears only octo state for that session and never clears other skills or sessions.

## What This Skill Must Do

When the user invokes Octo, the agent must:

1. Invoke SKC runtime directly with `skc octo ...`
2. Avoid replacing the flow with in-process `spawn_agent` fanout
3. Verify startup and surface concrete state/pane evidence
4. If active octo mode state is missing, initialize/sync it from canonical octo runtime state before proceeding
5. Keep octo state alive until the worker is terminal (unless explicit abort)
6. Handle cleanup and stale-pane recovery when needed

If `skc octo` is unavailable, stop with a hard error.

## Invocation Contract

```bash
skc octo [N:agent-type] "<task description>"
```

Examples:

```bash
skc octo 3:executor "analyze feature X and report flaws"
skc octo "debug flaky integration tests"
skc octo "ship end-to-end fix with verification"
```

### Octo-first launch contract

`skc octo ...` is the canonical launch path for coordinated execution.
Octo mode should carry visible worker delivery/verification lanes without
requiring a separate linked execution loop up front. SKC octo supports current-window multi-worker mode; explicit `N:agent-type` values select worker count and shared role.

- **Canonical launch:** use plain `skc octo ...` for the coordinated worker.
- **Verification ownership:** keep one lane focused on tests, regression coverage, and evidence before shutdown.
- **Typed lanes:** model delivery, verification, architecture, or specialist work as task `lane` metadata plus `required_role` / `allowed_roles`; claiming enforces owner, role, dependency, and lease order.
- **Escalation:** use a new explicit follow-up task only when later manual work still needs a persistent single-owner fix/verification loop.
- **Deprecation:** nested octo execution commands have been removed. Use plain `skc octo ...` for coordinated execution.

### Octo + Voyage bridge

Use `$voyage` for durable leader-owned goal/ledger tracking and `$octo` for parallel visible tmux execution lanes. When Octo is launched with an active `.skc/_session-{sessionid}/voyage/goals.json`, worker task/status context may include leader-owned Voyage context: `.skc/_session-{sessionid}/voyage/goals.json`, `.skc/_session-{sessionid}/voyage/ledger.jsonl`, the active goal id, SKC goal mode, and the `fresh_leader_goal_get_required` checkpoint policy.

Workers provide task status and verification evidence only. They do not own Voyage goal state, create worker ledgers, mutate `.skc/_session-{sessionid}/voyage`, auto-launch Octo from Voyage, or perform hidden SKC goal mutation. Workers must not run `skc voyage checkpoint`; checkpoint authority stays with the leader after worker tasks are terminal. Voyage does not auto-launch Octo and performs no hidden goal mutation. The leader uses terminal Octo evidence plus the current-session active SKC goal snapshot and strict quality gate to run `skc voyage checkpoint --goal-id <id> --status complete --evidence "<octo evidence mentioning .skc/_session-{sessionid}/voyage and <id>>" --quality-gate-json <quality-gate-json-or-path>`.

### Worker command override

Important: `N:agent-type` (for example `3:executor`) selects the worker count and role prompt. Plain `skc octo "task"` defaults to 3 executor workers; `skc octo 1:executor "task"` is the explicit single-worker form.

To launch the worker with a specific SKC-compatible command, use `SKC_OCTO_WORKER_COMMAND`:

```bash
SKC_OCTO_WORKER_COMMAND="bun packages/coding-agent/src/cli.ts" skc octo executor "update docs and report"
```

## Preconditions

Before running Octo, confirm:

1. `tmux` installed (`tmux -V`)
2. Current leader session is inside tmux (`$TMUX` is set)
3. `skc` command resolves to the intended install/build
4. If running repo-local `node bin/skc.js ...`, run `npm run build` after `src` changes
5. Check HUD pane count in the leader window and avoid duplicate `hud --watch` panes before split

Suggested preflight:

```bash
tmux list-panes -F '#{pane_id}\t#{pane_start_command}' | rg 'hud --watch' || true
```

If duplicates exist, remove extras before `skc octo` to prevent HUD ending up in worker stack.

## Pre-context Intake Gate

Before launching `skc octo`, require a grounded context snapshot:

1. Derive a task slug from the request.
2. Reuse the latest relevant snapshot in `.skc/context/{slug}-*.md` when available.
3. If none exists, create `.skc/context/{slug}-{timestamp}.md` (UTC `YYYYMMDDTHHMMSSZ`) with:
   - task statement
   - desired outcome
   - known facts/evidence
   - constraints
   - unknowns/open questions
   - likely codebase touchpoints
4. If ambiguity remains high, gather brownfield facts with focused repo inspection or a canonical read-only role agent first, then run `$sonar --quick <task>` before octo launch.
5. If current correctness depends on official docs, version-aware framework guidance, best practices, or external dependency behavior, gather evidence before or alongside worker launch using supported surfaces only: focused repo inspection for local facts, `planner` for broad context mapping/sequencing, `architect` for architecture or external-doc-risk assessment, and direct web/search tools when configured.

Do not start the worker pane until this gate is satisfied; if forced to proceed quickly, state explicit scope/risk limitations in the launch report.

For simple read-only brownfield lookups during intake, use narrow repo inspection first; for broader mapping, delegate to `planner` or `architect` with a concrete fact-finding assignment.

## Follow-up Staffing Contract

When `$octo` is used as a follow-up mode from Blueprint, carry forward the approved plan's explicit **available-agent-types roster** and convert it into concrete staffing guidance before launch:

- keep worker-role choices inside the known roster
- state that SKC octo launches the requested worker count and role allocation
- state the suggested reasoning level for each lane when available
- explain why each lane exists (delivery, verification, specialist support)
- Include `skc octo "<task>"` as the launch hint and Voyage as the default durable follow-up. Mention single-owner execution only when requested or needed as a fallback.
- if the ideal role is unavailable, choose the closest role from the roster and say so
- For multi-worker follow-up execution, do not pass an inline "Split lanes: A..., B..." sentence as the whole task. `skc octo` rejects ambiguous inline lane splits because they previously caused every worker to receive the same broad task. Use explicit markdown lane sections instead:
  ```md
  ### Lane A — Delivery
  Implement delivery-only changes and evidence.

  ### Lane B — Verification
  Add focused tests and smoke evidence.
  ```
  Explicit `### Lane <id> — <title>` sections are converted into distinct worker-owned initial tasks.

## Current Runtime Behavior (As Implemented)

`skc octo` currently performs:

1. Parse args (`N`, `agent-type`, task), default to 3 workers, and cap workers at 20.
2. Non-dry-run: detect the current tmux leader context with `display-message -p "#S:#I #{pane_id}"` before creating state or worktrees.
3. Initialize octo state:
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/config.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/manifest.v2.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/tasks/task-*.json` (one per explicit lane section, otherwise one worker-owned compatibility task per worker)
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/worker-1.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/status.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/lifecycle.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/heartbeat.json`
4. Resolve the worker command from `SKC_OCTO_WORKER_COMMAND` or the active `skc` entrypoint.
5. Split the current tmux window like SKC octo: worker 1 is split horizontally to the right of the leader, workers 2..N are vertically stacked in the right column, then `select-layout main-vertical` and `main-pane-width` keep leader-left/worker-right at roughly 50/50.
6. Launch the worker with:
   - `SKC_OCTO_NAME=<octo-name>`
   - `SKC_OCTO_WORKER_ID=worker-1`
   - `SKC_OCTO_STATE_ROOT=<leader-cwd>/.skc/_session-{sessionid}/state/octo`
   - optional `SKC_OCTO_WORKTREE_PATH=<path>` when worktree mode is active
7. Automatically integrate worker worktree commits during leader monitoring:
   - dirty worker worktrees are auto-checkpointed before integration
   - clean-ahead worker history is merged into the leader with a runtime merge commit
   - diverged worker history is cherry-picked into the leader
   - idle/done/failed worker worktrees are cross-rebased onto the updated leader after integration; working workers are skipped
   - conflicts are aborted, recorded, and reported to the leader mailbox without falsely advancing `last_integrated_head`
8. Store pane/target/integration/lifecycle evidence in config/manifest/snapshot: `tmux_session`, `tmux_session_name`, `tmux_target`, leader pane id, worker pane ids, `worker_lifecycle_by_id`, and `integration_by_worker`.
9. Return control to the leader; follow-up uses `status`, `resume`, `shutdown`, and `skc octo api`.

Important:

- Leader remains in the existing left pane.
- Worker panes are independent full SKC worker CLI sessions on the right side of a leader-left/worker-right split.
- Worker CLI selection is Octo worker-only: `SKC_OCTO_WORKER_CLI` and `SKC_OCTO_WORKER_CLI_MAP` accept only `auto` or `skc`; legacy/provider values such as `codex`, `claude`, or `gemini` are rejected before launch.
- The worker may run in a dedicated git worktree (`skc octo --worktree[=<name>]`) while sharing the octo state root.
- `shutdown` kills only the recorded worker pane after confirming it still belongs to the stored tmux target and is not the leader pane. It never kills the tmux session.

## Required Lifecycle (Operator Contract)

Follow this exact lifecycle when running `$octo`:

1. Start octo and verify startup evidence (octo line, tmux target, worker pane id, state dir, `worker_lifecycle_by_id.<worker>.lifecycle_state=ready` after startup ACK).
2. Monitor task progress with runtime/state tools first (`skc octo status <octo-name>`, `skc octo resume <octo-name>`, task files).
3. Wait for terminal task state and integration settlement before shutdown:
   - `pending=0`
   - `in_progress=0`
   - `failed=0` (or explicitly acknowledged failure path)
   - no pending integration request/conflict (`status` / `resume` must not report `phase=awaiting_integration`)
4. Only then run `skc octo shutdown <octo-name>`.
5. Verify shutdown evidence and preserved state (`phase=complete`, worker runtime status `stopped`, lifecycle `stopped` with a matching graceful shutdown request id). If shutdown is forced before evidence-backed task completion, expect `phase=cancelled` or `phase=failed`; if tasks are complete but integration is still pending or conflicted, expect `phase=awaiting_integration`, not `complete`.

Do not run `shutdown` while the worker is actively writing updates unless user explicitly requested abort/cancel. Do not treat ad-hoc pane typing as primary control flow when runtime/state evidence is available.

### Active leader monitoring rule

While an octo is running, keep checking live octo state until terminal completion without burning repeated LLM polling turns.

Preferred low-token pattern: start a single `monitor` tool call that polls `skc octo monitor <octo-name>` in the shell, prints one compact summary line only when phase/task counts/integration state change, and exits once the octo reaches a terminal or awaiting-integration state (`complete`, `failed`, `cancelled`, `awaiting_integration`):

```bash
prev=""; while :; do
  if ! out=$(skc octo monitor <octo-name>); then
    printf 'octo monitor failed\n'
    break
  fi
  sig=$(printf '%s\n' "$out" | grep -E '^- (phase|tasks|workers|integrations): ' | tr -s '[:space:]' ' ')
  if [ "$sig" != "$prev" ]; then
    printf '%s\n' "$sig"
    prev="$sig"
  fi
  phase=$(printf '%s\n' "$out" | sed -n 's/^- phase: //p')
  case "$phase" in
    complete|failed|cancelled|awaiting_integration) break ;;
  esac
  sleep 30
done
```

Fallback (only when `monitor` is unavailable):

```bash
sleep 30 && skc octo monitor <octo-name>
```
The mutating monitor path also performs bounded liveness recovery: expired task claims, stale heartbeat claims, and missing recorded worker panes are requeued instead of leaving work permanently `in_progress`.

### Opt-in stalled-worker continuation

`SKC_OCTO_AUTO_CONTINUE_STALLED_WORKERS=1` enables a separate, default-off monitor-only nudge for a stalled live worker. It is considered only when the octo is running (not dry-run), the worker heartbeat is stale (using `SKC_OCTO_HEARTBEAT_STALE_MS`, default `120000` ms), and all of these checks pass:

- The recorded pane id is a non-leader `%<number>` pane that tmux currently reports in the recorded `tmux_target` as that same pane id; no other pane is targeted.
- Shutdown authority is proven absent; valid-present and invalid/unreadable records veto continuation without suppressing normal stale-claim recovery.
- Lifecycle is `ready` or `working`, and worker status is a structurally valid non-terminal state (not `draining`, `failed`, or `unknown`).
- One current non-terminal task is `in_progress`, assigned to and claimed by that worker; the stored claim record exactly matches its owner, token, and lease.
- The lease remains valid through the entire next hold interval.

The policy has at most two attempts per immutable incident: attempt 1 reserves a 30-second hold, then attempt 2 reserves a 120-second hold only after attempt 1 was recorded as sent and its hold elapsed. A retry still requires the heartbeat to be stale and every fence above to pass. Reservations and outcomes are create-without-clobber journal records keyed to the incident identity; a pre-existing reservation, an unknown/missing/non-sent outcome after restart, or a second-attempt record fails closed rather than sending again.

Each eligible attempt sends only the fixed continuation prompt to that verified recorded worker pane, followed by Enter. It does not replay provider output or a prior prompt, inspect or inject dynamic pane content, cross pane boundaries, kill or relaunch workers, create/split panes, or extend/rewrite claims. This bounded nudge is not automatic recovery for a dead, shutdown, reassigned, terminal, or lease-expired worker. When it cannot act, use `skc octo status <octo-name>` / `skc octo monitor <octo-name>` and the documented state evidence; manual pane intervention remains the last-resort fallback.

Continuation input is unsupported on psmux and native Windows send-keys fallback transports: the fixed prompt is not dispatched there because equivalent literal-input semantics are not proven. Startup's existing empty-pane worker command fallback is separate and unchanged.

## Operational Commands

```bash
skc octo status <octo-name>
skc octo monitor <octo-name>
skc octo resume <octo-name>
skc octo shutdown <octo-name>
```

Semantics:

- `status`: read-only snapshot path; it does not recover claims, replay notifications, integrate worker commits, or sync HUD state.
- `monitor`: mutating monitor path; reads octo snapshot, recovers expired/stale worker claims, applies pending worker worktree integration, replays notifications, syncs HUD state, and returns task counts, worker state, tmux target/pane evidence, `worker_lifecycle_by_id`, and `integration_by_worker`.
- `resume`: mutating monitor path; performs the same liveness-recovery and integration-aware live snapshot for reconnect/inspection flows.
- `list`: pure read path; lists known octos without integrating worker commits.
- API/read-only snapshot operations are pure unless explicitly documented as a monitor path.
- `claim-task`: mutating task path; before granting a new claim, it recovers expired claims and rejects claims from workers already classified as not live.
- `shutdown`: writes per-worker graceful `shutdown-request.json`, moves lifecycle through `draining` to `stopped`, kills the recorded worker pane when it still belongs to the stored tmux target, removes clean created worktrees, marks worker runtime status stopped, and sets phase from task, lifecycle, and integration state: `complete` only when all tasks have verified `completion_evidence`, every worker has matching graceful shutdown lifecycle evidence, and no integration request/conflict is pending; `awaiting_integration` when tasks and lifecycle are complete but leader integration still requires action; `failed` when tasks failed/blocked or completed tasks lack valid evidence; and `cancelled` when work remains pending or in progress. It preserves `.skc/_session-{sessionid}/state/octo/<octo-name>` as evidence.

## Data Plane and Control Plane

### Control Plane

- Current tmux leader window and one or more worker panes.
- `skc octo` lifecycle commands.
- `skc octo api claim-task` and `skc octo api transition-task-status`.

### Data Plane

- `.skc/_session-{sessionid}/state/octo/<octo-name>/config.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/manifest.v2.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/phase.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/events.jsonl`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/trace.jsonl`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/trace-errors.jsonl`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/telemetry.jsonl`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/monitor-snapshot.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/integration-report.md`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/tasks/task-1.json` (includes structured `completion_evidence` after completed transitions)
- `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/worker-1/<message-id>.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/worker-1.json` (legacy compatibility view)
- `.skc/_session-{sessionid}/state/octo/<octo-name>/notifications/<notification-id>.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/startup-ack.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/status.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/lifecycle.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/heartbeat.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/shutdown-request.json`
- `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/nudges/<fingerprint>.json`
- `.skc/_session-{sessionid}/reports/octo-commit-hygiene/<octo-name>.ledger.json`

## Octo Mutation Interop (CLI-first)

Use `skc octo api` for machine-readable task lifecycle operations.

```bash
skc octo api worker-startup-ack --input '{"octo_name":"my-octo","worker_id":"worker-1","protocol_version":"1"}' --json
skc octo api claim-task --input '{"octo_name":"my-octo","worker_id":"worker-1"}' --json
skc octo api transition-task-status --input '{"octo_name":"my-octo","task_id":"task-1","to":"completed","worker_id":"worker-1","claim_token":"<claim-token>","completion_evidence":{"summary":"Completed requested work and verified it locally.","items":[{"kind":"command","status":"passed","summary":"Focused test passed","command":"bun test packages/coding-agent/test/skc-runtime/octo-runtime.test.ts"}],"files":["packages/coding-agent/test/skc-runtime/octo-runtime.test.ts"],"notes":"Include at least one passed command or verified inspection/artifact item."}}' --json
skc octo api update-worker-status --input '{"octo_name":"my-octo","worker_id":"worker-1","status":"working","current_task_id":"task-1"}' --json
skc octo api recover-stale-claims --input '{"octo_name":"my-octo"}' --json
skc octo api read-traces --input '{"octo_name":"my-octo"}' --json
skc octo api create-task --input '{"octo_name":"my-octo","subject":"Verify delivery","description":"Run verification","owner":"worker-1","lane":"verification","required_role":"executor","depends_on":["task-1"]}' --json
```

Canonical worker lifecycle operations:

- `worker-startup-ack` before task work; this records startup ACK and moves `workers/<worker>/lifecycle.json` to `ready`
- `claim-task`
- `update-worker-status` when the worker starts/stops a task-local activity; this updates worker-reported `status.json` without replacing the runtime lifecycle source of truth
- `recover-stale-claims` is leader/runtime-owned; it clears expired claim files, requeues in-progress tasks claimed by stale workers, and records `task_claim_recovered` events without modifying terminal task records or completion evidence
- `transition-task-status` with the claim token, worker id, and structured `completion_evidence` object
- `release-task-claim`
Claim eligibility is ordered and must not be bypassed: explicit task id selection, task status/terminal checks, owner/assignee checks, lane/role checks, dependency/blocked checks, then active lease creation. `lane` is descriptive metadata; `required_role` and `allowed_roles` are the enforced worker role gates.

Completion evidence is stored inline on the task record as `completion_evidence`. It must include a non-empty `summary`, an `items` array, and at least one item with `status: "passed"` or `status: "verified"`. Valid item kinds are `command`, `inspection`, and `artifact`; command items require `command`. The camel-case alias `completionEvidence` is accepted by the API input, but legacy string `evidence` and separate evidence files are not part of the public completion contract.

Mailbox, notification, heartbeat, stale-claim recovery, startup ACK, events, monitor snapshots, approvals, and shutdown request/ack operations are also available. Run `skc octo api --help` for the full list.

Structured trace records in `trace.jsonl` are append-only schema version 1 entries. Each trace references the legacy `events.jsonl` source via `source_event_id`, keeps `event_type`, worker/task ids, and includes `evidence_refs` for completion evidence or claim recovery when available. Trace append failures are isolated in `trace-errors.jsonl` and do not break `events.jsonl` compatibility.

## SKC-native concept parity

SKC ports octo-mode concepts from `../../oh-my-codex`, not code or OMX/Codex-specific assumptions:

| Concept | SKC-native equivalent |
|---------|-----------------------|
| Worker identity/inbox/mailbox paths | `.skc/_session-{sessionid}/state/octo/<octo-name>/workers/<worker>/identity.json`, `inbox.md`, and per-message mailbox records under `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/<worker>/`. |
| Startup ACK | `skc octo api worker-startup-ack`, persisted as `workers/<worker>/startup-ack.json`. |
| Claim-safe lifecycle APIs | `claim-task`, `transition-task-status`, and `release-task-claim` with worker ownership and claim-token guards. |
| Delivery states and deferred pane attempts | Native notification records under `.skc/_session-{sessionid}/state/octo/<octo-name>/notifications/` with `pending`, `sent`, `queued`, `deferred`, `failed`, `delivered`, and `acknowledged` states. |
| Opt-in memory-guard relaunch | Lifecycle nudges remain non-destructive by default. On Linux only, a worker whose durable `memory-guard.json` explicitly enables automatic action may be checkpointed and relaunched after sustained pressure, bounded retries, current claim validation, and a continuation-safe handoff; unsupported platforms and missing authority remain advisory-only. |

Forbidden assumptions: do not copy OMX paths, Codex notify payload formats, OMX process names, or source code directly. Keep tmux as the current runtime; native split-worker TUI remains roadmap-only.

Worker protocol:

- Send startup ACK with `worker-startup-ack` before task work.
- Report worker activity with `update-worker-status`; this is the worker-reported status plane, not the runtime lifecycle state.
- Claim pending work with `claim-task`.
- Transition the task to `completed`, `failed`, or `blocked` with `transition-task-status`, including claim token and evidence for completion.
- Commit or leave worktree changes in the worker worktree; the leader `monitor`/`resume` path will auto-checkpoint dirty worktrees and integrate committed history where possible.
- Record implementation/verification evidence in normal task output and state files; leader integration/conflict notifications are delivered through `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/leader-fixed.json`.

## Environment Knobs

Useful runtime env vars:

- `SKC_TMUX_COMMAND` / `SKC_OCTO_TMUX_COMMAND`
  - tmux executable override (default `tmux` on POSIX; `psmux` / `pmux` / `tmux` resolution on native Windows). `SKC_TMUX_COMMAND` applies to every SKC tmux flow; `SKC_OCTO_TMUX_COMMAND` is honored as an octo-path alias. Values are executable paths/names, not shell command lines.
  - Native Windows psmux boundary: a generic-banner `tmux.exe` alias is classified by matching its executable identity with resolved `psmux.exe` / `pmux.exe` companions. Unresolved or conflicting identity evidence fails closed with `skc_tmux_provider_ambiguous`; `SKC_PSMUX_COMMAND` must resolve to the same executable identity as the selected alias.
  - Managed psmux session creation, attachment, lifecycle mutation, and octo startup remain unsupported because psmux cannot provide the immutable native session identity required by the owner-isolation contract. Use WSL or verified native tmux for live octo workers.
  - Windows psmux namespace boundary: psmux uses the tmux-compatible global `-L <namespace>` flag for server isolation, but SKC does not accept flags in `SKC_TMUX_COMMAND` or expose structured runtime `-L` support.
- `SKC_OCTO_WORKER_COMMAND`
  - worker command override (default resolves to active SKC entrypoint or `skc`)
- `SKC_OCTO_STATE_ROOT`
  - octo state root override (default `<cwd>/.skc/_session-{sessionid}/state/octo`)

## Failure Modes and Diagnosis

Operator note (important for SKC panes):
- Manual Enter injection (`tmux send-keys ... C-m`) can appear to "do nothing" when a worker is actively processing; Enter may be queued by the pane/task flow.
- This is not necessarily a runtime bug. Confirm worker/octo state before diagnosing worker failure.
- Avoid repeated blind Enter spam; it can create noisy duplicate submits once the pane becomes idle.

### Common failures

- **Outside tmux:** non-dry-run launch fails before octo state or worktrees are created. Start `skc octo` from an attached tmux leader pane.
- **Split failure:** startup records a failed phase if state was already initialized, rolls back created worktrees, and never kills the leader tmux session.
- **Worker API ENOENT:** octo state is missing or `SKC_OCTO_STATE_ROOT` points somewhere else. Check `.skc/_session-{sessionid}/state/octo/<octo-name>/` before assuming worker failure.
- **Stale pane on shutdown:** shutdown only kills a recorded worker pane when it still belongs to the stored `tmux_target` and is not the leader pane. Stale panes outside that target require manual inspection.
- **Integration conflict:** `skc octo monitor <octo-name>` / `resume` aborts the failing merge, cherry-pick, or worker rebase; `skc octo status <octo-name>` is read-only inspection. Inspect `.skc/_session-{sessionid}/state/octo/<octo-name>/integration-report.md`, `.skc/_session-{sessionid}/state/octo/<octo-name>/events.jsonl`, `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/leader-fixed.json`, and `.skc/_session-{sessionid}/reports/octo-commit-hygiene/<octo-name>.ledger.json`.

### Safe Manual Intervention (last resort)

Use only after checking `skc octo status <octo-name>` and state evidence:

1. Inspect octo files:
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/config.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/tasks/task-1.json`
   - `.skc/_session-{sessionid}/state/octo/<octo-name>/mailbox/worker-1.json`
2. Use supported octo surfaces before manual pane intervention:
   - `skc octo status <octo-name>` for current recorded state
   - `skc octo monitor <octo-name>` when a live monitor/update loop is needed
   - `skc octo api <operation>` only for documented programmatic operations
3. If the recorded worker pane is stuck in an interactive state, safely return to idle prompt first:
   - optional interrupt `C-c` or escape flow (CLI-specific) once, then re-check `skc octo status <octo-name>` and relevant state files
4. Send one concise trigger only when runtime/state checks show manual prompt input is needed:
   - `tmux send-keys -t %<worker-pane> "continue current task; report status" C-m`
5. Re-check task state, worker mailbox, and `skc octo status <octo-name>`.

### Shutdown reports success but stale worker panes remain

Cause:
- The stale pane was not the recorded worker pane, no longer belonged to the stored `tmux_target`, or came from a previous failed run.

Fix:
- Manually inspect panes before cleanup and kill only verified stale worker panes.

## Clean-Slate Recovery

Run from leader pane:

```bash
# 1) Inspect panes
tmux list-panes -F '#{pane_id}	#{pane_current_command}	#{pane_start_command}'

# 2) Kill verified stale worker panes only (examples)
tmux kill-pane -t %450
tmux kill-pane -t %451

# 3) Shut down recorded octo state/workers through the supported octo runtime
# Replace <octo-name> with the octo from `skc octo list` / `skc octo status`.
skc octo shutdown <octo-name>

# 4) Retry
skc octo executor "fresh retry"
```

Guidelines:

- Do not kill the leader pane.
- Do not kill HUD panes unless intentionally restarting HUD.
- Prefer `skc octo shutdown <octo-name>` for recorded active workers; use manual pane cleanup only for verified stale panes.

## Required Reporting During Execution

When operating this skill, provide concrete progress evidence:

1. Octo started line (`Octo started: <name>`)
2. tmux target and worker pane id
3. task state from read-only `skc octo status <octo-name>`, mutating `skc octo monitor <octo-name>`, or `.skc/_session-{sessionid}/state/octo/<octo-name>/tasks/task-1.json`
4. shutdown outcome (`phase=complete`, worker status `stopped`) when the run is terminal; incomplete shutdowns must report `phase=cancelled`/`failed`, and integration-blocked shutdowns must report `phase=awaiting_integration`

Do not claim success without file/pane evidence.
Do not claim clean completion if shutdown occurred with `in_progress>0`.
Use `skc octo status <octo-name>` and `skc octo monitor <octo-name>` as the supported operator aids for status inspection; keep raw state-file or pane evidence available for manual intervention and proof.

## Programmatic Octo Orchestration

Use the `skc octo ...` CLI for both interactive and scripted orchestration.

### Supported current surfaces

- **`skc octo ...` CLI** — Launch with visible tmux panes.
- **`skc octo status <octo-name>`** — Read current octo/task/worker state.
- **`skc octo monitor <octo-name>`** — Follow live progress.
- **`skc octo shutdown <octo-name>`** — Stop recorded active workers and move the octo toward terminal state.
- **`skc octo api <operation>`** — Use only for documented programmatic operations.
- **Octo state files** — Inspect `.skc/_session-{sessionid}/state/octo/<octo-name>/` when you need status, task, or mailbox evidence after launch.

### Cleanup distinction

Use `skc octo shutdown <octo-name>` for recorded active workers. After shutdown reports a terminal state and required evidence is preserved, use supported `skc state ...` session/mode cleanup commands only when you are intentionally clearing state; do not delete octo state by hand during an active run. Use manual tmux/session cleanup only for verified stale panes that are not handled by the documented shutdown flow.

### Automation example

```
1. skc octo executor "fix bugs"
2. skc octo status <octo-name>
3. skc octo shutdown <octo-name>
4. Clean up the finished octo state for <octo-name>
```

## Limitations

- Worktree provisioning requires a git repository and can fail on branch/path collisions
- send-keys interactions can be timing-sensitive under load
- stale panes from prior runs can interfere until manually cleaned

## Scenario Examples

**Good:** The user says `continue` after the workflow already has a clear next step. Continue the current branch of work instead of restarting or re-asking the same question.

**Good:** The user changes only the output shape or downstream delivery step (for example `make a PR`). Preserve earlier non-conflicting workflow constraints and apply the update locally.

**Bad:** The user says `continue`, and the workflow restarts discovery or stops before the missing verification/evidence is gathered.

<!-- skc:cmdref:start state -->
### Generated command reference: state

When the Octo task set completes or the user requests planning or persistence, mark Octo ready for handoff.

Commands:
- `skc state octo write --input '{"current_phase":"handoff"}' --json`
  - Marks the workflow ready for the skill-tool chain guard.
- `skc state octo handoff --to <blueprint|sonar|voyage> --json`
  - Bridge command run in-process by the skill tool after slash-skill dispatch.

Examples:
- handoff state write:
```
skc state octo write --input '{"current_phase":"handoff"}' --json
```

Aliases and bridges:
- octo -> blueprint|sonar|voyage: `skc state octo handoff --to <blueprint|sonar|voyage> --json`
<!-- skc:cmdref:end state -->

The skill tool dispatches `/skill:blueprint`, `/skill:sonar`, or `/skill:voyage` in the same turn. It atomically switches workflows and syncs both active-state files; do not run the handoff verb separately.
