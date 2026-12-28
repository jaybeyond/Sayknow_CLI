---
name: blueprint
description: Blueprint consensus planning and approval before execution
argument-hint: "[--interactive] [--deliberate] [--architect openai-code] [--critic openai-code] <task description>"
level: 4

source: "forked from upstream blueprint skill and rebranded for SKC"
---

# Blueprint: Consensus Planning

Blueprint is the consensus planning workflow. It triggers iterative planning with Planner, Architect, and Critic agents until consensus is reached, with **BLUEPRINT-DR structured deliberation** (short mode by default, deliberate mode for high-risk work).

## Usage

```
/skill:blueprint "task description"
```

## Flags

- `--interactive`: Enables extra mid-loop user prompts (draft review in step 2 and one-at-a-time reconciliation in step 6c). Regardless of this flag, step 8 requires explicit approval of the final revision. Unless already approved, offer Refine further / Approve execution via Voyage / Approve execution via Octo / Stop here through `ask`. Never auto-execute.
- `--deliberate`: Forces deliberate mode for high-risk work. Adds pre-mortem (3 scenarios) and expanded test planning (unit/integration/e2e/observability). Without this flag, deliberate mode can still auto-enable when the request explicitly signals high risk (auth/security, migrations, destructive changes, production incidents, compliance/PII, public API breakage).
- `--architect openai-code`: Use OpenAI code for the Architect pass when OpenAI code CLI is available. Otherwise, briefly note the fallback and keep the default SKC Architect review.
- `--critic openai-code`: Use OpenAI code for the Critic pass when OpenAI code CLI is available. Otherwise, briefly note the fallback and keep the default SKC Critic review.
- `--write --stage <type> --stage_n <N> --artifact <markdown file path or markdown string>`: Native artifact write path persisting Planner, Architect, Critic, revision, ADR, and final pending-approval plan markdown under `.skc/_session-{sessionid}/plans/blueprint/<run-id>/`. Use this instead of editing `.skc/` files directly.

## Usage with interactive mode

```
/skill:blueprint --interactive "task description"
```

<!-- skc:cmdref:start state -->
### Generated command reference: state

After explicit execution approval, a finalized Blueprint can hand off directly to Octo or Voyage. Do not rewrite the final phase first.

Commands:
- `skc state blueprint handoff --to <octo|voyage> --json`
  - Bridge command run in-process by the skill tool after slash-skill dispatch.

Examples:
- check final plan state:
```
skc state blueprint read --json
```

Aliases and bridges:
- blueprint -> octo|voyage: `skc state blueprint handoff --to <octo|voyage> --json`
<!-- skc:cmdref:end state -->
## Corrupt current-session state recovery

When Blueprint detects its own current-session state is corrupt, tampered, unreadable, or stale on resume, run `skc state clear --force --mode blueprint` before reseeding or restarting. Scope the clear to the current session via `--session-id`, the command payload, or `SKC_SESSION_ID`; it clears only Blueprint state for that session and never clears other skills or sessions.

## Behavior

## Planning/Execution Boundary

Blueprint is a planning module. It may inspect context and draft or update plan/spec/proposal artifacts, but it MUST mark those artifacts as `pending approval` unless the user has explicitly opted into execution in the current turn or via the structured approval UI. Before explicit execution approval, it MUST NOT run mutation-oriented shell commands, edit source files, commit, push, open PRs, invoke execution skills, or delegate implementation tasks.

Explicitly naming `voyage` or `octo` (including `/skill:` and `skc` forms) **to authorize execution of this finalized revision** counts as opting into execution for that skill — do not re-ask for the same consent. Mentioning a workflow or choosing it before the revision exists is not final approval.

Persist planning artifacts and handoffs through the Blueprint CLI writer, never direct `.skc/` edits:
Direct `write`, `edit`, or `ast_edit` calls against `.skc/_session-{sessionid}/specs`, `.skc/_session-{sessionid}/plans`, `.skc/_session-{sessionid}/state`, or any other `.skc/` path are forbidden unless an explicit force override is active.

```bash
skc blueprint --write --stage <type> --stage_n <N> --artifact "markdown file path or markdown string"
# restricted role agents use:
skc blueprint --write --stage <type> --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT
```

Use stage values that match the producer or artifact kind, such as `planner`, `architect`, `critic`, `revision`, `post-interview`, `adr`, or `final`. Increment `--stage_n` for each consensus-loop pass. The `--artifact` value may be either a markdown file path prepared outside `.skc/` for ingestion or the markdown content string itself. The native `--write` handler also accepts `--artifact-env SKC_BLUEPRINT_ARTIFACT` to read markdown from that per-command env override. It persists markdown under `.skc/_session-{sessionid}/plans/blueprint/<run-id>/stage-<NN>-<stage>.md`, maintains an `index.jsonl` audit log, and for `final` stages additionally writes a `pending-approval.md` copy. Direct `write`, `edit`, or `ast_edit` calls against `.skc/_session-{sessionid}/specs`, `.skc/_session-{sessionid}/plans`, `.skc/_session-{sessionid}/state`, or any other `.skc/` path are forbidden unless an explicit force override is active.

While Blueprint is active it is a pre-approval planning phase: product-code mutation tools (`write`/`edit`/`ast_edit`) and product-mutating `bash` (e.g. `tee src/...`, redirects into the project tree) are blocked, exactly like Sonar. Leaders may pass `--artifact` markdown inline or, when an artifact is too large to pass inline, stage it as a file in a system temp directory (`os.tmpdir()`/`$TMPDIR`, `/tmp`, `/var/tmp`) outside the project tree and pass that path — never write scratch files into the repo or `.skc/`. Product code is mutated only after the plan is approved and execution begins.

Restricted read-only role agents (`planner`, `architect`, and `critic`) must pass markdown content through the `SKC_BLUEPRINT_ARTIFACT` env override with `--artifact-env SKC_BLUEPRINT_ARTIFACT`; their restricted bash environment intentionally disables artifact file-path ingestion so a verdict command cannot persist arbitrary file contents.

After a role agent persists a stage artifact, its model-facing response to the caller SHOULD be receipt-only: return the `skc blueprint --write --json` receipt (`run_id`, `path`, `stage`, `stage_n`, `sha256`, `created_at`) plus the minimal verdict/status fields the caller needs for routing, and do **not** paste the full persisted markdown back into the parent conversation. Downstream reviewers should receive the artifact path/receipt and read the persisted file themselves when they actually need the body. This preserves the audit trail while preventing Planner/Architect/Critic verdict bodies from being duplicated into the main-agent context.

RECEIPT-ONLY guideline: role agents (`planner`, `architect`, and `critic`) persist durable outputs via `skc blueprint --write` and return ONLY the receipt fields (`run_id`, `path`, `sha256`) plus verdict/status routing fields; include `stage` and `stage_n` when available, and never return the full persisted body.

This skill runs SKC planning in consensus mode for the provided arguments.

The consensus workflow:
1. **Planner** creates the initial plan and a compact **BLUEPRINT-DR summary** before review. Launch the Planner ONCE per run as a detached, resumable subagent (await it before the Architect) and record its returned subagent id as the run's persisted Planner id; persist the stage with `skc blueprint --write --stage planner --stage_n 1 --artifact-env SKC_BLUEPRINT_ARTIFACT --planner-id <id> --planner-resumable <true|false>` (see **Persisted role agents** below):
   - After persistence, return only the receipt/path plus compact planning status; do not paste the full plan markdown back to the caller unless explicitly requested.
   - Principles (3-5)
   - Decision Drivers (top 3)
   - Viable Options (>=2) with bounded pros/cons
   - If only one viable option remains, explicit invalidation rationale for alternatives
   - Preserved surfaces: existing UI, modules, and contracts the work must reuse unchanged, plus at least one acceptance criterion that proves the user's end-to-end outcome on that real surface (not only per-component checks)
   - Deliberate mode only: pre-mortem (3 scenarios) + expanded test plan (unit/integration/e2e/observability)
2. **User feedback** *(--interactive only)*: If `--interactive` is set, use the `ask` tool to present the draft plan **plus the Principles / Drivers / Options summary** before review (Proceed to review / Request changes / Skip review). Otherwise, automatically proceed to review.
3. **Review fan-out after Planner persistence**: launch the Architect and Critic ONCE per run as detached, resumable review lanes against the same immutable Planner receipt/path/sha/stage_n. Their pass-1 fan-out remains parallel when Critic is **plan-only** and does not consume Architect output (see **Persisted role agents** below).
   - **Architect lane**: challenge architecture, surface tradeoff tensions, and enrich thin plans with synthesis or missed sub-scope. Persist with `skc blueprint --write --stage architect --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT --architect-id <id> --architect-resumable <true|false> --lane-verdict <token> --json`, then return receipt/path plus `CLEAR`/`WATCH`/`BLOCK` and `APPROVE`/`COMMENT`/`REQUEST CHANGES`.
   - **Plan-only Critic lane**: independently check quality, principle-option consistency, alternatives, risks, acceptance criteria, and verification; reject a plan that rebuilds a surface the user asked to reuse, or whose acceptance criteria never exercise the end-to-end outcome on the real surface; when the plan is thin, request concrete expansion rather than only defects. Persist with `skc blueprint --write --stage critic --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT --critic-id <id> --critic-resumable <true|false> --lane-verdict <token> --json`, then return receipt/path plus `OKAY`/`ITERATE`/`REJECT`.
   - **Sequential fallback**: if Critic must evaluate Architect findings, verdict, antithesis, tradeoffs, synthesis, status, or any Architect-produced artifact, await the Architect result before issuing that Architect-dependent Critic pass.
   - Every Architect/Critic assignment, including each pass-2+ re-review assignment in step 5, MUST instruct the reviewer to include `--lane-verdict <token>` on its existing `skc blueprint --write`: Architect passes its Architectural Status token (`CLEAR`/`WATCH`/`BLOCK`), and Critic passes its verdict token (`OKAY`/`ITERATE`/`REJECT`). The flag is optional so legacy invocations stay valid.
   - **Persisted-verdict reuse:** Before launching or resuming either review lane for a Planner/revision receipt, inspect that run's `index.jsonl` and the deterministic `stage-<NN>-architect.md` / `stage-<NN>-critic.md` artifacts for the current `stage_n`. Skip only the matching lane when its persisted artifact is readable, its on-disk SHA-256 matches its ledger receipt, and it explicitly records the exact current reviewed-plan `path`, `sha256`, and `stage_n` together with a valid lane verdict. Reuse both lanes only when both independently meet those checks; otherwise run only the missing, stale, malformed, or unbound lane. A changed plan receipt, absent/corrupt ledger or artifact, hash mismatch, missing reviewed-plan binding, invalid/missing verdict, or any uncertainty MUST run the normal review lane(s); never infer approval from run state or a prior review alone. Reused Architect evidence still requires `CLEAR` and `APPROVE`; reused Critic evidence still requires `OKAY`, and the existing review join gate and user approval remain mandatory.
4. **Review join gate**: before consensus, revision, reconciliation, finalization, or approval, verify both Architect and Critic receipts/verdicts exist for the same Planner artifact/pass (`path`, `sha256`, `stage_n`). A non-`CLEAR` Architect verdict, non-`APPROVE` Architect decision, or any non-`OKAY` Critic verdict routes back to Planner revision; do not finalize from only one review lane.
5. **Re-review loop** (max 5 iterations; **runtime-enforced**): Any non-`OKAY` Critic verdict (`ITERATE` or `REJECT`) or Architect result that is not `CLEAR`/`APPROVE` MUST run the same full closed loop. Pass 2+ resumes the SAME persisted Architect and Critic lane subagents with the mandatory re-review context bundle and runs sequentially Architect -> Critic: await the Architect result and its receipt/path before assigning Critic; Critic receives the current-pass Architect receipt/path and performs the rule-5 counter-review before consolidated feedback routes to Planner revision. From pass 2, both reviewers are bound by the five-rule ratchet: delta-only review, novelty justification, verdict monotonicity, severity scoping, and Critic counter-review of Architect scope inflation; unjustified inflation does not force a revision.
   a. Collect Architect + Critic feedback
   b. Revise the plan by resuming the SAME persisted Planner subagent with consolidated Architect + Critic feedback (see **Persisted role agents** below); fall back to a fresh Planner spawn only per the fallback routing table

   **Re-review context bundle (pass 2+; mandatory):** Every pass-2+ Architect or Critic assignment MUST include:
   1. the explicit review pass number `N` for that lane, stated literally as `review pass N` in the assignment text, where **N is the ordinal review pass for that lane across the entire Blueprint run/re-review loop** (equivalently the opener-iteration ordinal): the review of the initial Planner artifact is `review pass 1`, the review of the first revised Planner artifact is `review pass 2`, and so on; **N never resets within an opener iteration and never resets when a new `revision` opener begins in the same run** — it increments monotonically with every review the lane performs in the run. This ordinal is a workflow counter distinct from the runtime lane budget (which counts lane writes per opener iteration, WI-5): at the default budget the two coincide numerically, but the ratchet ("from pass 2") always keys off the run-level N so normal post-revision re-reviews activate delta-only review, monotonicity, and the sequential cadence;
   2. the current revision receipt under review (`path`, `sha256`, `stage_n`);
   3. the prior Planner/revision artifact path that the previous pass reviewed;
   4. the prior same-lane review artifact path (`stage-NN-architect.md` / `stage-NN-critic.md`) with its receipt fields;
   5. the consolidated prior blockers and the revision's claimed resolutions, as orchestrator-collected pointers into those artifacts (never pasted bodies);
   6. Critic pass-2+ only: the current-pass Architect receipt/path, awaited first per the sequential cadence, so the rule-5 counter-review is evaluable.

   **The re-review context bundle remains mandatory regardless of whether a reviewer is resumed or uses a fresh-spawn fallback.** A fresh-spawn fallback always receives everything required to apply delta-only review (rule 1), novelty justification (rule 2), monotonicity (rule 3), severity scoping (rule 4), and counter-review (rule 5).
   c. For pass 2+, resume (or fresh-spawn only per the routing table) Architect -> Critic sequentially: await the Architect result and receipt/path, then issue Critic with the mandatory context bundle, including the current-pass Architect receipt/path. Critic performs the rule-5 counter-review before consolidated feedback routes to Planner revision.
      - Persist each Planner revision with `skc blueprint --write --stage revision --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT --json` before re-review, then pass the receipt/path forward instead of duplicating the full revision markdown in the parent conversation.
   d. Re-join Architect and Critic verdicts for the same revised Planner artifact/pass
   e. Repeat this loop until Critic returns `OKAY` **and** Architect is `CLEAR`/`APPROVE` for the same Planner artifact/pass, or 5 iterations are reached
   f. If 5 iterations are reached without Critic `OKAY` plus Architect `CLEAR`/`APPROVE`, **stop opening further planner/revision passes**. Present the best version to the user (interactive) or surface `PLANNING-STUCK` (headless). Do **not** auto-start implementation.
   g. **Runtime budget (#3165):** native `skc blueprint --write` refuses a new `planner`/`revision` that would open consensus iteration **> max** (default **5**, overridable via `skc.blueprint.maxIterations` in project/user `.skc/settings.json`, integer 1..20). Cap uses the same iteration definition as the HUD (`planner`/`revision` openers in `index.jsonl`). Overflow exits **3**, prints operator-visible **`PLANNING-STUCK`** on stdout (and stderr detail; JSON includes `planning_stuck: true`), and still allows `architect`/`critic` within an already-opened pass plus `post-interview`/`adr`/`final` so the best plan can be escalated to `pending approval` without auto-execution. A new `--run-id` starts a fresh budget.
6. **Post-Blueprint interview** (intent reconciliation gate): After the review join gate has both Critic `OKAY` and Architect `CLEAR`/`APPROVE` for the same Planner artifact/pass, and before the plan is finalized, reconcile the consensus plan against the user's actual intent. The goal is to make sure Blueprint did not silently bake in assumptions that conflict with what the user wants.
   a. **Collect open items** from the run: every assumption the Planner/Architect/Critic resolved by assumption rather than by stated fact, every ambiguity flagged during review, and every decision the loop made without explicit user input. Source these from the persisted `planner`/`architect`/`critic`/`revision` stage artifacts, not from memory.
   b. **Cross-check prior context for conflicts**: glob `.skc/_session-{sessionid}/specs/sonar-*.md` and other prior specs/plans/context relevant by topic. For each, list points where the consensus plan contradicts, weakens, or expands beyond a previously crystallized decision, constraint, or non-goal. Cite the conflicting artifact and line/section.
   c. **Reconcile with the user via the `ask` tool (always, regardless of `--interactive`)**: Never stop idle with plain-text prose after the consensus loop. Every reconciliation question MUST go through the `ask` tool with contextual options plus free-text.
      - If open items exist, confirm the open assumptions and conflicts **one at a time** with the `ask` tool, weakest/highest-impact first, polishing intent. If any confirmation reveals that the plan diverges from user intent, route the consolidated correction back into the re-review loop (step 5b Planner revision) and re-run Architect + Critic before returning here. Cap at the same 5-iteration ceiling.
      - If the plan is crystal clear (no open assumptions or prior-context conflicts), skip straight to the step 8 final-options `ask` instead of inventing filler questions.
      - For every confirmed open item, embed the resolved outcome into the final plan under an **## Intent Reconciliation** section so the `pending approval` artifact records each decision; record any item the user explicitly defers as an open confirmation under that same section.
   d. Persist the reconciliation with `skc blueprint --write --stage post-interview --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT --json`, then return the receipt/path plus a compact status (reconciled-clean / reconciled-with-revision / open-confirmations-pending) instead of pasting the full body.
7. On reconciliation completion, re-check the review join gate (Critic `OKAY` plus Architect `CLEAR`/`APPROVE` for the same Planner artifact/pass), mark the plan `pending approval` unless explicit execution approval has already been captured, persist the ADR/final plan via `skc blueprint --write --stage final --stage_n <N> --artifact-env SKC_BLUEPRINT_ARTIFACT`, and do not directly edit `.skc/_session-{sessionid}/plans`. Final plan must include ADR (Decision, Drivers, Alternatives considered, Why chosen, Consequences, Follow-ups) and, when present, the **## Intent Reconciliation** section.
8. **Final approval gate (with explicit-execution exception):** If the user already approved this unchanged final revision for a specific execution skill, skip the re-ask and proceed to step 9 using the route for that approval source. Otherwise, **always** present the finalized plan via the `ask` tool (regardless of `--interactive`) with `workflowGate: { stage: "blueprint", kind: "approval" }` on a single question so RPC/headless clients receive a `blueprint`/`approval` workflow gate, not a Sonar question gate. Use these options:
   - **Refine further** — re-run the consensus loop / request changes, then return here
   - **Approve execution via Voyage (Recommended)** — goal-tracked autonomous execution
   - **Approve execution via Octo** — only when tmux-based interactive worker parallelization is required
   - **Stop here** — keep the plan as `pending approval` and make no further changes

   When asking, include a free-text option. Do not replace the approval question with plain text.
9. On approval: hand off to Voyage by default or to Octo only when the user explicitly needs tmux-based interactive worker parallelization. On **Refine further**, return to the step 5 re-review loop. On **Stop here**, leave the `pending approval` artifact and stop. Never implement directly.

   - **Structured approval:** After the final `ask` approval, invoke the `skill` tool once with the selected `voyage` or `octo` destination. This atomically demotes Blueprint and loads the destination's instructions. Do not rewrite `final` or use `--force`.
   - **Explicit user command for this final revision without `ask`:** Use `skc state blueprint handoff --to <octo|voyage> --json` once for the authorized target, then `skc skills read voyage` or `skc skills read octo`. Do not call `skill` after CLI handoff. Never use the CLI as a fallback for a refused, cancelled, expired or mismatched approval.
   - Restricted review roles still use `skc blueprint --write` to persist review artifacts.

> **Important:** Architect and Critic MAY run in the same parallel batch only for the plan-only Critic lane after Planner persistence (review pass 1). Pass 2+ re-reviews MUST run sequentially Architect -> Critic: await Architect before issuing Critic, pass the current-pass Architect receipt/path to Critic for the rule-5 counter-review, then apply the same review join gate before consensus.

## Consensus iteration cap (operator contract)

- Default max consensus iterations: **5** (`skc.blueprint.maxIterations`).
- On cap: exit code **3**, marker **`PLANNING-STUCK`** (stdout), no silent re-loop, no automatic voyage/octo handoff. Opener budget is `max(index.jsonl openers, on-disk stage-*-{planner,revision}.md count)` so a missing/empty/malformed ledger cannot fail open after prior openers.
- Headless/CI: treat `PLANNING-STUCK` / exit 3 as terminal planning failure for orchestration/watchdogs.
- Interactive: present best existing plan via the final approval gate; residual critic findings stay as caveats.
- Override example (project `.skc/settings.json`):

```json
{
  "skc": {
    "blueprint": {
      "maxIterations": 3
    }
  }
}
```

## Per-lane review budget (operator contract)

- Default: **1** Architect pass and **1** Critic pass per opener iteration.
- Override via `skc.blueprint.maxReviewPassesPerLane`: project `.skc/settings.json` overrides user settings; the value is an integer **1..10** registered in the public settings schema.
- On overflow: exit code **3** with the **`PLANNING-STUCK`** marker and lane-specific JSON/stderr detail.
- `post-interview`, `adr`, and `final` are always allowed.
- Identical re-writes dedupe without stuck-signaling — including after a crash between artifact write and ledger append: the identical retry repairs the missing ledger row and returns the dedupe receipt.
- A new `--run-id` starts a fresh budget.
- A rule-2-justified blocker routes through a Planner `revision` opener (new iteration, fresh lane budget), never a second same-iteration review pass.
- Override example (project `.skc/settings.json`):

```json
{
  "skc": {
    "blueprint": {
      "maxIterations": 3,
      "maxReviewPassesPerLane": 2
    }
  }
}
```


Follow this Blueprint-internal consensus workflow for consensus mode details.

### Persisted role agents (consensus loop)

The Planner, Architect, and Critic are **same-session persisted subagents**. Launch the Planner detached once and await it before review fan-out; Architect and Critic are also launched once per run as detached, resumable subagents in the pass-1 fan-out (parallel only for the plan-only Critic lane tied to the same Planner receipt/path/sha/stage_n). On pass 2+, resume the SAME persisted Planner with consolidated feedback and resume the SAME persisted Architect and Critic lane subagents with the mandatory re-review context bundle instead of fresh-spawning. Do NOT modify the subagent control surface; use existing `subagent` resume/steer controls only.

**Persistence boundary:** same-parent, active-session continuity only. Resumability requires retained subagent resume metadata and a persistent parent session (in-memory parent yields `resumable:false`), not just `.skc` run-state. A terminal subagent can still resume when its retained descriptor points at a saved subagent session; after process restart, missing metadata, or failed/unavailable resume, use the fresh role/lane fallback.

**Resume routing table (for every persisted role: Planner, Architect, and Critic)** (per re-review pass, when resuming that role's persisted id):

| Resume outcome | Action |
|---|---|
| `running` | `steer`/inject that role's follow-up context to the same id, then await — do NOT fresh-spawn |
| `queued` | retain/update the queued message or `await` the same id — do NOT fresh-spawn just because it is queued |
| `context_unavailable`, `not_found`, `no_runner`, `resume_failed` | fresh-spawn fallback for that role/lane on that pass; record the fallback metadata. `not_found` should only mean same-session resume metadata is unavailable, not merely that a terminal live job was evicted. |
| terminal (`completed`/`failed`/`cancelled`) + follow-up message | resume the same id when context is available; otherwise use the fresh-spawn fallback above |

**Ratchet synergy:** a resumed Architect or Critic natively retains prior-pass context, but the re-review context bundle remains mandatory regardless so the fresh-spawn fallback remains fully functional and applies all five rules.

**Recording persisted-role-agent metadata** (audit/routing only — never claim `subagent list` proves resumability, since the snapshot does not expose `resumable`). Ride the matching optional flags on the role's normal `--write` for the pass:

| Role | Normal write stage | Metadata flags |
|---|---|---|
| Planner | `planner` or `revision` | `--planner-id <id> --planner-resumable <true|false>` |
| Architect | `architect` | `--architect-id <id> --architect-resumable <true|false>` |
| Critic | `critic` | `--critic-id <id> --critic-resumable <true|false>` |

The existing fallback flags ride the same role's normal write: `--fallback-reason <context_unavailable|not_found|no_runner|resume_failed|process_restart|missing_record>`, `--fallback-attempted-id <id>`, `--fallback-stage-n <N>`, and optional `--fallback-receipt-path <fresh-role-stage-artifact-path>`. A planner/revision write records Planner fallback metadata, an Architect write records Architect fallback metadata, and a Critic write records Critic fallback metadata. Set the matching `--*-resumable` flag to `true` only when the parent session is provably persistent; set/record `false` after an observed `context_unavailable`; otherwise omit it (unknown). Fallback flags are recorded only when a fresh-spawn fallback actually occurs: a fallback record requires `--fallback-reason` **together with** `--fallback-attempted-id` and `--fallback-stage-n` (the failed id and the pass it failed on), while `--fallback-receipt-path` is optional.

## Pre-Execution Gate

### Why the Gate Exists

Execution skills (`voyage` and `octo`) drive implementation rather than scope discovery. When launched on a vague request like "octo improve the app", agents have no clear target — they waste cycles on scope discovery that should happen during planning, often delivering partial or misaligned work that requires rework.

The Blueprint-first gate intercepts underspecified execution requests and redirects them through the Blueprint consensus planning workflow. This ensures:
- **Explicit scope**: A PRD defines exactly what will be built
- **Test specification**: Acceptance criteria are testable before code is written
- **Consensus**: Planner, Architect, and Critic agree on the approach
- **No wasted execution**: Agents start with a clear, bounded task

### Good vs Bad Prompts

**Passes the gate** (specific enough for direct execution):
- `octo fix the null check in src/hooks/bridge.ts:326`
- `octo implement issue #42`
- `octo add validation to function processKeywordDetector`
- `octo do:\n1. Add input validation\n2. Write tests\n3. Update README`
- `octo add the user model in src/models/user.ts`

**Gated — redirected to Blueprint** (needs scoping first):
- `octo fix this`
- `octo build the app`
- `octo improve performance`
- `octo add authentication`
- `octo make it better`

**Bypass the gate** (when you know what you want):
- `force: octo refactor the auth module`
- `! octo optimize everything`

### When the Gate Does NOT Trigger

The gate auto-passes when it detects **any** concrete signal. You do not need all of them — one is enough:

| Signal Type | Example prompt | Why it passes |
|---|---|---|
| File path | `octo fix src/hooks/bridge.ts` | References a specific file |
| Issue/PR number | `octo implement #42` | Has a concrete work item |
| camelCase symbol | `octo fix processKeywordDetector` | Names a specific function |
| PascalCase symbol | `octo update UserModel` | Names a specific class |
| snake_case symbol | `octo fix user_model` | Names a specific identifier |
| Test runner | `octo npm test && fix failures` | Has an explicit test target |
| Numbered steps | `octo do:\n1. Add X\n2. Test Y` | Structured deliverables |
| Acceptance criteria | `octo add login - acceptance criteria: ...` | Explicit success definition |
| Error reference | `octo fix TypeError in auth` | Specific error to address |
| Code block | `octo add: \`\`\`ts ... \`\`\`` | Concrete code provided |
| Escape prefix | `force: octo do it` or `! octo do it` | Explicit user override |

### End-to-End Flow Example

1. User types: `octo add user authentication`
2. Gate detects: execution keyword (`octo`) + underspecified prompt (no files, functions, or test spec)
3. Gate redirects to **Blueprint** with message explaining the redirect
4. Blueprint consensus runs:
   - **Planner** creates initial plan (which files, what auth method, what tests)
   - **Architect** reviews for soundness
   - **Critic** validates quality and testability
5. On consensus approval, user chooses execution path:
   - **Voyage**: goal-tracked autonomous execution with verification (recommended default)
   - **Octo**: N coordinated parallel agents in tmux — only when tmux-based interactive worker parallelization is required
6. Execution begins with a clear, bounded plan

### Troubleshooting

| Issue | Solution |
|-------|----------|
| Gate fires on a well-specified prompt | Add a file reference, function name, or issue number to anchor the request |
| Want to bypass the gate | Prefix with `force:` or `!` (e.g., `force: octo fix it`) |
| Gate does not fire on a vague prompt | The gate only catches prompts with <=15 effective words and no concrete anchors; add more detail or use `/skill:blueprint` explicitly |
| Redirected to Blueprint but want execution | Use the structured approval option or explicitly say which execution skill should proceed; `just do it` / `skip planning` alone only ends planning with a `pending approval` artifact |
