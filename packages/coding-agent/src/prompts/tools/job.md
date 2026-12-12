Inspects, waits, or cancels async jobs.

Background job results are delivered automatically when complete. Jobs that back task subagents should be controlled via the `subagent` tool when it is available; use `job` for non-subagent jobs (async bash, monitors) and as a compatibility fallback. Running job output stays quiet by default to avoid flooding the conversation; use `tail` when you explicitly want to show/reopen retained output. Reach for this tool only when you need to inspect or intervene.

In the interactive TUI, supported managed foreground bash can be folded into a background job by pressing `Ctrl+B` twice while it is running. Raw shell `Ctrl+Z`/`bg` is not the supported path inside SKC because it bypasses job ownership and output-routing contracts.

# Operations

## `list: true`
Use to inspect what's running.

## `tail: [id, …]`
Show the retained output buffer for one or more background jobs without waiting.
- Use this to reopen/tail a backgrounded long-running bash/tool output after folding it away.
- Pass `since: <cursor>` (using the `cursor:` byte offset returned by a prior `tail` call) to read only incremental new output instead of re-reading from byte 0.
- Output is bounded by both the manager retention window and `max_chars` (default `8000`, showing the tail); stale cursors may report that only the retained tail is available.
- Prefer `tail` over polling when you only need to peek at progress, so the conversation can continue without flooding the TUI.

## `poll: [id, …]`
Block until the specified jobs finish or the wait window (~30 s, not configurable) elapses.
- **Do NOT loop `poll` to wait for long-running CI, builds, or tests.** Background jobs (`bash` with `async: true`) automatically deliver a single completion follow-up when they exit — end your turn instead so waiting costs zero tokens.
- Reserve `poll` for brief (<30 s) same-turn synchronization when a job is about to finish.
- Returns the current snapshot when the timer elapses; running jobs remain running.
- Completed jobs include their final output in the returned snapshot.

## `cancel: [id, …]`
Stop running jobs.
- Use when a job is stalled, hung, or no longer needed.
- Returns immediately after cancelling.
