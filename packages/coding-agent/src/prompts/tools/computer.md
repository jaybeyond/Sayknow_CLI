# computer

`computer` is available by default on supported Apple Silicon macOS. It controls the real desktop, so use it only when the task genuinely needs desktop inspection or control.

## Preferred workflow (Background AX first, Drive fallback)

1. **Prefer Background Accessibility (`inspect_elements` → `ax_press` / `ax_type` / `ax_focus`)** for native macOS apps: it acts on elements inside the target app **without moving the user's cursor or stealing focus**. Target elements by the stable `ref` (`r1_…`) shown in the `inspect_elements` table; `element_id` (`#N`) plus optional `snapshot_id` still works.
2. **Use `wait_for`** to wait for a UI condition instead of guessing with `wait`.
3. **Use `open`** to launch an installed macOS app, plain folder, or `http(s)`/`mailto:` link (background by default; foreground in `drive` mode).
4. **Use `mode: "dry_run"`** to validate targets, coordinates, and safety-gate verdicts before acting when unsure.
5. **Fall back to Drive (`click`/`type`/`drag`/`scroll`/`keypress`)** only when Accessibility cannot reach the target (canvas, game, custom WebView). Prefer `click` with `ref` over raw coordinates, and add `expect` to coordinate clicks.

## Safety contract

- Disabled means disabled: when the tool is disabled (`computer.alwaysOn=false` with `computer.enabled` unset/false) or the platform is unsupported, every action including `screenshot` fails with `COMPUTER_DISABLED` and captures nothing.
- **Mode ceiling:** `computer.mode` (`auto` default, `background`, `drive`, `dry_run`) caps execution. Per-call `mode` can narrow an action but never escalate above a stricter setting or an enclosing batch.
- **Excluded apps:** `computer.capture.excludeApps` covers listed bundle IDs (default: Keychain Access, Passwords, and common password managers) and their dot-separated helpers. Inspection, element actions, leases, waits, and pointer targets are refused with `COMPUTER_APP_EXCLUDED`. You cannot shrink this list.
- **Screenshots under exclusions:** on macOS 14+, `screenshot` (display, `window`, or `region` target), `include_screenshot`, and auto-screenshots use `ScreenCaptureKit` to exclude protected apps and indicator overlays natively. On macOS <14, filtered/targeted capture fails with `COMPUTER_CAPTURE_UNSUPPORTED_OS`; unfiltered full-display capture is allowed only when the exclusion list is empty.
- **Display scope & active-window indicator:** when a single monitor is scoped via `set_display_scope` (user confirmation required), observation, AX inspection, pointer/keyboard input, and headed browser actions are restricted to that monitor (`COMPUTER_OUT_OF_SCOPE` outside, `COMPUTER_DISPLAY_SCOPE_LOST` if unplugged). Active controlled windows and scoped displays show a click-through, non-activating border overlay (`computer.indicator.enabled`).
- **Verified targets:** every mutating action re-resolves its target live and commits through a native guard (lease + verification token). Pointer actions hit-test each point; a different element than expected fails with `COMPUTER_TARGET_MISMATCH`, and an unanswerable hit-test fails with `COMPUTER_TARGET_UNVERIFIABLE` without posting input.
- **No click retries:** the tool never retries a click. After `COMPUTER_CANCELLED` (timeout), `COMPUTER_TARGET_UNVERIFIABLE`, or `COMPUTER_TARGET_MISMATCH`, observe again (`inspect_elements`) before deciding whether to act.
- **Safety gate:** dangerous shell text (`curl | sh`, `sudo`, destructive `rm -rf`, etc.), disallowed URI schemes (`file://`, `javascript:`, `ssh://`, etc.), and password/secure text fields (targeted or currently focused) are hard-denied. Quit/close/lock chords (`Cmd+Q`/`Cmd+W`), Empty Trash (`Shift+Cmd+Delete`), system power chords, API keys/tokens/private keys typed into normal fields, and payment/login/signing/system-power targets always require confirmation even when `computer.safetyConfirmations=false`. Delete/send chords, plain `Delete` outside a text field, plain `Return` on focused action/launch buttons or risky dialogs, typed line breaks, duplicate message sends, and risky targets (EN/CJK/European Latin labels) require user confirmation. Never try to bypass or obfuscate blocked actions.
- **Post-action verification & stuck-run early stop:** `ax_type`, `ax_focus`, checkbox `ax_press`, and Drive `type` verify post-action state (`AXValue`, focus, toggle state) and fail with `COMPUTER_VERIFY_FAILED` if input was silently dropped, duplicated, or drifted to another control/app. Repeating an identical action 3 times without observed UI progress or producing 3 consecutive unchanged frames/states aborts early with `COMPUTER_STUCK_RUN`.
- **Kill-switch & user takeover:** the user can stop everything with **Esc twice within 1 second** or `Control+Option+Command+Escape`, and clears it with `/computer resume`. In Drive mode, user mouse or keyboard input interrupts the agent (`COMPUTER_USER_TAKEOVER`) until the user's next message. Stop and wait for the user on `COMPUTER_SUSPENDED`, `COMPUTER_USER_TAKEOVER`, `COMPUTER_CANCELLED`, or `COMPUTER_SUPERVISOR_NOT_LIVE`.

## Coordinate contract (Drive actions)

Coordinates are screenshot pixels of the active (or scoped) display, not CSS pixels and not normalized fractions. Use the latest successful `screenshot` dimensions as the frame; coordinates outside it fail with `COMPUTER_COORD_INVALID`. When screenshots are unavailable (for example on macOS <14 with a non-empty exclusion list), use `click` with `ref` instead of raw coordinates.

## Actions

The action object uses exact snake_case actions and fields; camelCase and unknown fields are rejected.

### Accessibility, waits, and launching
- `inspect_elements` — optional `app` (name, bundle id, or PID; default frontmost), `limit` (1..200, default 80), `diff_from` (`"last"` or a snapshot id of the same app; returns added/removed/changed elements instead of the table). Secure fields are never listed. When a built-in or user app note exists (`~/.skc/agent/computer/app-notes.json` or `/computer note`), a short `App note` line is appended to the table.
- `ax_press` / `ax_focus` — exactly one target: `ref`, or `element_id` with optional `snapshot_id` (default: latest snapshot).
- `ax_type` — target as above, `text`, optional `replace` (default `true`; `false` appends).
- `wait_for` — `condition`, optional `app`. Polls until the condition holds or the action `timeout` expires (`COMPUTER_WAIT_TIMEOUT`).
- `open` — `target` (installed app name, plain folder name/path, or `http`/`https`/`mailto` URL).
- `claim` — `app`, optional `window` (CGWindowID): holds an explicit app/window lease for this session and returns its id. `release` — `lease`. Most actions take leases automatically; claim only to keep other sessions out across several calls.

`condition` is one of: `{type:"element_exists"|"element_gone"|"element_enabled", target}`, `{type:"value_contains", target, text}`, `{type:"window_exists", title_contains?}`, `{type:"app_running", app}`, `{type:"ax_changed"}`, `{type:"screen_stable", stream_id, quiet_ms}` / `{type:"screen_changed", stream_id}`, or `{type:"all"|"any", conditions:[…]}` (1..8 children, nested at most two levels). `target` is `{ref}` or `{role, name?, identifier?}`.

### Displays, live streams, and virtual display isolation
- `list_displays` — enumerate online physical monitors (index, UUID, origin, size, scale, position, name).
- `set_display_scope` — restrict observation and control to one monitor (`display`: index, UUID, position keyword, or name; `"off"` clears). Always requires user confirmation.
- `live_start` / `live_frame` / `live_stop` — opt-in in-memory `ScreenCaptureKit` stream (`computer.liveCapture.enabled`, default off) for `screen_changed` / `screen_stable` waits and on-demand frames (never persisted to disk).
- `isolate_start` / `isolate_move` / `isolate_stop` / `isolate_status` — opt-in `CGVirtualDisplay` isolation (`computer.virtualDisplay.enabled`, default off; requires user confirmation on every start, mutually exclusive with display scope, write-ahead AX restoration journal).

### Drive (real mouse & keyboard)
- `screenshot` — capture the active/scoped display (`target: "display"` default), a single app window (`target: "window"`, `app`, optional `title_contains`), or a logical crop (`target: "region"`, `x`, `y`, `width`, `height`). Returns a `capture_id` tracked in the native frame registry.
- `click` — either `ref` or `x`+`y`; optional `button` (`left`, `right`, `middle`), `expect`, `capture_id`.
- `double_click` — `x`, `y`, optional `button`, `expect`, `capture_id`.
- `drag` — `x`, `y`, `to_x`, `to_y`, optional `button`, `expect`, `capture_id`. Both endpoints are verified.
- `move` — `x`, `y`, optional `button`, `capture_id`. `scroll` — `x`, `y`, `scroll_x`, `scroll_y`, optional `capture_id`.
- `type` — `text`. `keypress` — `keys` (non-empty string array). `wait` — `ms` (capped by the remaining timeout and 60000).

`expect` is `{ref}` or `{role?, name?}` (at least one); the live hit-test must match it or the action fails with `COMPUTER_TARGET_MISMATCH`.

### Composition
- `batch` — `actions`: 1..100 steps in order. A step's `expect_condition` (a `wait_for` condition) checks once before acting; a pointer step's `expect` still verifies the hit target, and both may be set on one step. Default `on_mismatch: "stop"`. For a false condition or `wait_for` timeout, `on_mismatch: "decide"` requires 1..4 `branches` of `{label, when, actions}` (`label` ≤80 chars, `when` ≤200 chars). When enabled, a small model can choose one pre-written branch; mode, gate, approval and lease checks still apply. Re-plan on `COMPUTER_NEEDS_PLANNER`; never branch around an ambiguous ref or failed target check.
- `parallel` — `lanes`: 1..4 of `{app, actions}`; each lane takes 1..100 `inspect_elements`, `wait_for`, `ax_press`, `ax_focus`, or `ax_type` steps. Lane AX actions must use `ref`, and refs must belong to the lane's app. Lanes on different apps run concurrently; lanes resolving to the same app run one after another. Each live lane holds an app lease, so another session using that app fails with `COMPUTER_APP_BUSY`.

Shared optional fields: `timeout` (seconds, default 30, 1..300), `include_screenshot` (boolean), `mode` (`"dry_run" | "background" | "drive"`).

## Examples

Inspect, then act on a background app without moving the cursor:

```json
{
  "action": "batch",
  "mode": "background",
  "actions": [
    { "action": "open", "target": "Notes" },
    { "action": "wait_for", "condition": { "type": "app_running", "app": "Notes" } },
    { "action": "inspect_elements", "app": "Notes" }
  ]
}
```

```json
{ "action": "ax_type", "ref": "r1_abcdefghijklmnop", "text": "meeting notes" }
```

Preview a verified click without posting input:

```json
{ "action": "click", "mode": "dry_run", "ref": "r1_abcdefghijklmnop" }
```

## Error recovery

- `COMPUTER_ELEMENT_STALE` / `COMPUTER_TARGET_MISMATCH` / `COMPUTER_TARGET_UNVERIFIABLE` / `COMPUTER_ELEMENT_AMBIGUOUS`: call `inspect_elements` again; do not repeat the same action blindly.
- `COMPUTER_WAIT_TIMEOUT`: the condition did not hold; inspect and re-plan. `COMPUTER_NEEDS_PLANNER`: no branch applied; re-plan.
- `COMPUTER_APP_BUSY` / `COMPUTER_DRIVE_BUSY`: another session or process holds the app or the real pointer/keyboard; wait or tell the user. `COMPUTER_LEASE_UNAVAILABLE`: native leases are unusable or the lease id is unknown.
- `COMPUTER_APP_EXCLUDED`: protected app or screenshots blocked by the exclusion list; do not work around it.
- `COMPUTER_AX_FAILED` / `COMPUTER_ELEMENT_DISABLED` / `COMPUTER_VERIFY_FAILED`: verify the control state; if `ax_type` failed verification on a custom/Electron input, fall back to Drive `click` + `type` when allowed.
- `COMPUTER_STUCK_RUN`: repeated actions produced no observed UI change; stop repeating the same step, inspect the screen or AX tree, and pick a different approach.
- `COMPUTER_MODE_RESTRICTED`: stay within background AX/`open` actions or ask the user to allow Drive mode.
- `COMPUTER_SAFETY_DENIED` / `COMPUTER_SECURE_FIELD_BLOCKED` / `COMPUTER_CONFIRMATION_DENIED` / `COMPUTER_CONFIRMATION_REQUIRED`: do not retry or bypass; inform the user.
- `COMPUTER_COORD_INVALID` / `COMPUTER_DISPLAY_STALE`: re-derive coordinates from a fresh screenshot, or use `ref`.
- `COMPUTER_USER_TAKEOVER` / `COMPUTER_SUPERVISOR_NOT_LIVE` / `COMPUTER_SUSPENDED` / `COMPUTER_CANCELLED`: stop acting and wait for the user (for `COMPUTER_SUSPENDED`, tell the user they can run `/computer resume`).
- `COMPUTER_PERMISSION_REQUIRED`: ask the user to grant only the missing permissions listed in the error.
- `COMPUTER_OUT_OF_SCOPE` / `COMPUTER_DISPLAY_SCOPE_LOST` / `COMPUTER_DISPLAY_NOT_FOUND` / `COMPUTER_DISPLAY_AMBIGUOUS`: target is outside the active display scope or the scoped monitor disconnected; do not switch monitors without user approval.
- `COMPUTER_FEATURE_DISABLED` / `COMPUTER_CAPTURE_UNSUPPORTED_OS` / `COMPUTER_STREAM_UNAVAILABLE` / `COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE`: requested opt-in feature or OS capability is disabled or unavailable.
