# Native computer-use tool

Status: **implemented (macOS Apple Silicon)** — coordinate contract, macOS 14+
`ScreenCaptureKit` filtered capture (`display`, `window`, `region`) and legacy
fallback, bounded in-memory live streams (`live_start`/`live_frame`/`live_stop`),
opt-in `CGVirtualDisplay` isolation with AX restoration journal, single-monitor
display scope (`list_displays`/`set_display_scope`), click-through active-window
indicator overlays, TCC preflight, guarded Drive input primitives, background
Accessibility actions with stable refs and `expect` checks, `wait_for`
conditions, cross-process app/drive leases with `claim`/`release`, `parallel`
per-app lanes, an opt-in batch branch decider, trace recording
(`/computer record`) and LLM-free replay (`skc computer replay`), safe `open`,
deterministic safety gate, double-`Esc` kill-switch + `/computer
[status|resume]` user-only reset, and Drive-mode human takeover detection are
implemented and verified by automated unit/integration tests; operator-run live
macOS desktop acceptance drills remain manual. See
[`docs/tools/computer.md`](../tools/computer.md) for the full contract.

A new, model-agnostic `computer` tool that lets any model drive the user's real
macOS desktop via the OpenAI computer-use action set. Built fresh (the
open-source `openai/codex` repo has no GUI computer-use source to copy; only the
public action *schema* is mirrored).

This feature was scoped through SKC's Sonar (requirements) and Blueprint
(Planner/Architect/Critic consensus) workflows. The full Sonar spec and
the consensus plan + ADR are the authoritative source of truth; this document is
the committed summary and roadmap.

## Locked decisions (ADR summary)

- **Target:** the user's real macOS desktop, OS-native control. v1 is macOS-only
  (Linux/Windows deferred behind the same tool schema).
- **Driver:** any model via a generic structured tool-call interface — no
  provider-specific computer-use API.
- **Action set:** the exact OpenAI computer-use primitives — `screenshot`,
  `click`, `double_click`, `move`, `drag`, `scroll`, `type`, `keypress`, `wait`
  — later extended with Accessibility, `wait_for`, lease, `batch`, and
  `parallel` actions (see below).
- **Implementation:** built fresh in the Rust `skc-natives` crate (napi),
  exposed through `packages/natives` to a new
  `packages/coding-agent/src/tools/computer.ts`, kept deliberately lower-level
  than the existing `browser` tool (coordinate/input primitives only, no web
  semantics).
- **Coordinate contract:** one normalized coordinate space for the primary
  display. The returned screenshot's pixel dimensions *are* the action
  coordinate space; Rust owns the transform to macOS logical points
  (Retina/HiDPI-safe).
- **Permissions:** macOS TCC (Accessibility + Screen Recording) auto-preflighted;
  on a missing grant, open the relevant Settings pane and return a clear
  "grant then retry/relaunch" error.
- **Gating:** discoverable by default on Apple Silicon macOS (`darwin` /
  `arm64`), with `computer.alwaysOn=false` as the off-switch and
  `computer.enabled=true` for explicit enablement; `computer.mode` (`auto`,
  `background`, `drive`, `dry_run`) caps execution and per-call `mode` cannot
  escalate past a stricter setting.
- **Safety:** deterministic safety gate (`safety-gate.ts`, hard-deny + user
  confirmations via `computer.safetyConfirmations`) plus a global kill-switch
  outside model control (`Esc` twice within 1 second or
  `Control+Option+Command+Escape`) that aborts actions, releases held
  keys/buttons, and suspends further input. Reset is strictly user-only
  (`/computer resume`), never via the model-facing tool or remote ACP.
- **Architecture:** every primitive delegates to one central Rust
  `execute_action` state machine (preflight, validation, cancellation, audit,
  screenshot policy, release-all) so per-primitive methods cannot drift past the
  safety contract. The in-process supervisor sits behind a `SupervisorClient`
  boundary so an out-of-process daemon can replace it later without changing the
  napi surface.

## Capture + coordinate contract (shipped)

`crates/skc-natives/src/computer/coords.rs` implements the pure, framework-free
core: `NormalizedDisplay` maps a screenshot-space pixel `(x, y)` to a macOS
logical point via per-axis scale and the display's logical origin, rejecting
out-of-bounds and non-finite inputs. It is unit-tested (scale 1.0/2.0,
fractional and anisotropic scale, non-zero origins, edges, out-of-bounds,
invalid scale) and requires no display or granted permissions.

`crates/skc-natives/src/computer/capture.rs` (macOS) implements the read-only
`screenshot` primitive: it captures the primary display via CoreGraphics into a
PNG and derives the `NormalizedDisplay` scale from captured physical pixels vs
logical bounds, surfacing a missing Screen Recording grant as
`CaptureError::CaptureFailed` (never a silent black frame). Verified live: a
real, non-uniform primary-display capture decodes as a PNG with matching
dimensions (`cargo test -p skc-natives --ignored captures_non_uniform_primary_display`).

This legacy CoreGraphics capture is unfiltered and is used only on macOS <14
when `computer.capture.excludeApps` is empty (otherwise macOS <14 fails closed
with `COMPUTER_CAPTURE_UNSUPPORTED_OS`). On macOS 14+,
`crates/skc-natives/src/computer/screen.rs` + `screen.m` are exposed through
`ComputerController::capture` and run `ScreenCaptureKit` with an
`SCContentFilter` (`AppFilter::ExceptApps`) that strips excluded apps and active
indicator overlays natively across `display`, `window` (with `title_contains`
filtering), and `region` targets, registering frames in `FRAME_REGISTRY` for
`capture_id` staleness checks.

## Delivery roadmap

Delivery ships a `screenshot`+`click`+`type` vertical slice first; the remaining
six primitives fast-follow; v1 acceptance = all nine primitives drive a real
macOS app end-to-end plus a kill-switch drill (per-primitive napi unit tests +
manual macOS E2E).

| Slice | Scope | Status |
|-------|-------|--------|
| Coordinate contract + planning docs | `coords` module + unit tests + this doc | **done** |
| Native screen capture (`screenshot`) | `capture` module, primary display, PNG + scale | **done (verified live)** |
| TCC preflight (`permissions`) | Accessibility + Screen Recording checks, Settings openers, fail-closed guards | **done (verified live)** |
| napi screenshot binding (`computerScreenshot`) | napi → `packages/natives` → TS | **done (verified live)** |
| Native input orchestration (`input`) | `InputController` click/double_click/move/drag/scroll/type/keypress + release_all over an `EventSink` | **done** (unit-tested + live cursor-move verified) |
| Central `execute_input` / `gate_supervisor_action` gate | preflight + supervisor + human takeover + cancellation + release-all | **done** (unit-tested) |
| Kill-switch supervisor + retryable `CGEventTap` listener | `supervisor` (fail-closed `input_allowed`, user-only `resetSupervisor` / `/computer resume`) + `arbiter` + retryable `hotkey` `CFRunLoop` thread | **done** (unit-tested) |
| Background AX, safe `open`, modes & deterministic safety gate | `ax.rs`, `open_target.rs`, `safety-gate.ts`, `computer.ts`, `ComputerController` napi, turn-scoped `clearUserTakeover` | **done** (unit & integration tested) |
| Refs, guarded commits, exclusions | `ax_ref.rs` selectors and `r1_` refs, `resolveTarget`/`commitAx`, `ComputerGuard` on every input call, `computer.capture.excludeApps`, `expect`, `computer.clickVerification` | **done** (unit & integration tested) |
| Leases and `parallel` lanes | `lease.rs` cross-process `flock` leases (app, window, `drive`), `claim`/`release`, 1..4 per-app lanes | **done** (unit & integration tested) |
| `wait_for`, `diff_from`, branch decider | `conditions.ts`, `ax_diff.rs`, `decider.ts` (`computer.decider.enabled`, off by default) | **done** (unit tested) |
| Trace recording and replay | `/computer record`, `skc-computer-trace/1`, `skc computer replay` | **done** (unit tested) |
| Filtered capture (ScreenCaptureKit) | `screen.rs` / `screen.m` app-filtered `display`/`window`/`region` capture, `FrameRegistry`, OS branch | **done** (unit & integration tested; live SCK fixture probe requires attended consent) |
| Live screen streams & virtual displays | `capture_stream.rs`, `virtual_display.rs`/`.m`, `live_start`/`live_frame`/`live_stop`, `isolate_start`/`isolate_stop`, AX window frame restorer | **done** (unit & integration tested; virtual display creation requires per-start consent) |
| Display scope & active-window indicator | `display.rs`, `scope.rs`, `indicator.rs`, `indicator_overlay.m`, `list_displays`, `set_display_scope`, browser headed PID gate | **done** (unit & integration tested) |
| Manual macOS E2E acceptance | Live app background AX write, physical double-`Esc`, Drive mouse takeover, and `#[ignore]` live Rust drills | manual (requires macOS hardware + granted TCC + human operator) |

Automated Rust, native N-API, and TypeScript suites cover the coordinate
contract, permission preflight, supervisor/arbiter state machines, retryable
event-tap lifecycle, safety gate, turn-scoped takeover clearing, and `/computer`
recovery. Live desktop acceptance drills (real app writes, physical double-`Esc`,
Drive mouse intervention, and the 5 `#[ignore]` Rust live tests) require a human
operator on granted Apple Silicon macOS hardware.

## Freefall-inspired native extensions

The native `computer` tool extends the low-level Drive primitives above (while
keeping full backward compatibility):

- **Background Accessibility (`ax.rs`)**: `inspect_elements`, `ax_press`,
  `ax_type`, and `ax_focus` act on `#N` elements inside a target macOS app
  without moving the user's cursor or stealing focus, re-verifying live element
  PID/role/enabled state before every action and excluding/blocking
  `AXSecureTextField` password fields.
- **Safe `open` (`open_target.rs`)**: resolves installed macOS `.app` bundles,
  plain folders, and `http`/`https`/`mailto` links without shell expansion,
  opening in the background (`open -g`) by default in `auto`/`background` mode.
- **Execution modes & ceiling (`computer.mode`)**: `auto`, `background`,
  `drive`, and `dry_run` (preview only, zero OS events); per-call `mode` can
  never escalate above a stricter user setting.
- **Double-Esc kill-switch & Drive human takeover (`arbiter.rs`, `hotkey.rs`)**:
  pressing Esc twice within 1 second latches global suspension in every mode;
  untagged human input (keys, clicks, scrolls, or pointer movement past
  `computer.pointerTolerance`) immediately aborts Drive-mode execution while
  leaving background AX actions uninterrupted.
- **Deterministic safety gate (`safety-gate.ts`)**: hard-denies shell-obfuscated
  dangerous commands, refused URI schemes, and secure fields (both targeted and
  currently focused); always confirms quit/close/lock/empty-trash/power chords,
  API-key/token/private-key text entry, and payment/login/signing/system-power
  targets even with confirmations disabled; confirms delete/send chords, plain
  `Delete` outside text fields, plain `Return` on focused action/launch buttons
  or risky dialogs, duplicate message sends, multi-line typed text, and risky
  buttons/dialogs across English, CJK, and European Latin labels (with safe
  back-out button recognition).
- **Post-action verification, stuck-run early stop, and app notes (`ax.rs`, `stuck-guard.ts`, `app-notes.ts`)**:
  `ax_type`, `ax_focus`, checkbox `ax_press`, and Drive `type` verify post-step
  state (`COMPUTER_VERIFY_FAILED`) to prevent silent drops, focus drift, and
  duplicated text; 3 identical no-progress actions or 3 consecutive unchanged
  observations abort early (`COMPUTER_STUCK_RUN`); curated and user-editable
  per-app notes (`~/.skc/agent/computer/app-notes.json`, `/computer note`)
  attach short app quirks to `inspect_elements` output.

## Verified targets, waits, leases, and replay

- **Refs and `expect`:** `inspect_elements` returns a stable `ref` per element,
  derived from a structural selector (app, window, role/identifier/ordinal path;
  never names, values, or coordinates). AX actions and `click` accept `ref`;
  coordinate actions accept `expect` (`{ref}` or `{role?, name?}`).
- **Guarded native contract:** TypeScript resolves the live target, runs the
  safety gate on it, and passes a `ComputerGuard` (owner, optional reserved leases, verification
  tokens, exclusion list) to native code. Native input refuses without a guard,
  acquires or validates leases, re-hit-tests each pointer point against the tokens, and
  refuses keyboard input into an excluded frontmost app; `commitAx` re-resolves
  and re-checks lease and token. Any failure posts zero input. The final
  hit-test and the HID post are still separate calls.
- **Click timeouts:** hit-tests use a 500 ms AX timeout with one internal retry,
  then fail with `COMPUTER_TARGET_UNVERIFIABLE` and send nothing. The tool never
  retries a click; a call whose deadline passes during the hit-test returns
  `COMPUTER_CANCELLED`, and the late result takes no lease and posts no input.
- **`wait_for`:** element, value, window, app-running, `ax_changed`, and
  `all`/`any` conditions polled with 100–500 ms backoff until the action
  deadline (default 30 s).
  Inside `batch`, a step's `expect_condition` takes the same condition and
  checks it once before the step runs; it is separate from the pointer `expect`.
- **Leases and `parallel`:** cross-process `flock` leases per app, per window,
  and one global `drive` lock; conflicts fail immediately with
  `COMPUTER_APP_BUSY`/`COMPUTER_DRIVE_BUSY`. `parallel` runs up to 4 per-app lanes
  of AX actions by `ref`; lanes on different apps run concurrently, lanes on the
  same app run in turn.
- **Branch decider:** off by default (`computer.decider.enabled`). Only after a
  decide step's `expect_condition` is false or its `wait_for` times out, a small session model picks one
  planner-written branch (max 4) from role/name-only element lines (≤12,000
  chars, no values, refs, secure fields, or excluded apps), at most 8 times per
  batch. It never writes actions, and chosen actions go through the normal gate,
  approvals, leases, and mode ceiling; otherwise `COMPUTER_NEEDS_PLANNER`.
- **Recording and replay:** `/computer record start|stop|list|delete` writes
  `skc-computer-trace/1` JSONL traces (5,000 steps / 5 MiB, no screenshots,
  typed text parameterized unless `--include-text`). `skc computer replay`
  replays AX/ref steps and waits without an LLM, needs `--allow-app` or an
  interactive yes, keeps per-action approvals, and exits `0`/`1`
  (`COMPUTER_REPLAY_MISMATCH`)/`2`.
