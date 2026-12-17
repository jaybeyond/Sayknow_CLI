# Native computer-use tool

Status: **implemented (macOS Apple Silicon)** — coordinate contract, native
`screenshot` capture, TCC preflight, supervisor-gated Drive input primitives,
background Accessibility actions, safe `open`, deterministic safety gate,
double-`Esc` kill-switch + `/computer [status|resume]` user-only reset, and
Drive-mode human takeover detection are implemented and verified by automated
unit/integration tests; operator-run live macOS desktop acceptance drills remain
manual.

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
  `click`, `double_click`, `move`, `drag`, `scroll`, `type`, `keypress`, `wait`.
- **Implementation:** built fresh in the Rust `skc-natives` crate (napi),
  exposed through `packages/natives` to a new
  `packages/coding-agent/src/tools/computer.ts`, kept deliberately lower-level
  than the existing `browser` tool (coordinate/input primitives only, no web
  semantics).
- **Coordinate contract:** a single normalized virtual display. The returned
  screenshot's pixel dimensions *are* the action coordinate space; Rust owns the
  transform to macOS logical points (Retina/HiDPI-safe) and display selection.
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
  dangerous commands, refused URI schemes, and secure fields; requires user
  confirmation for quit/close/delete/send chords, multi-line typed text, and
  risky AX buttons/dialogs (with safe back-out button recognition).
