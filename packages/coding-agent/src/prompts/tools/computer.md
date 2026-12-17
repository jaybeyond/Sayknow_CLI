# computer

`computer` is available by default on supported Apple Silicon macOS. It controls the real desktop, so use it only when the task genuinely needs desktop inspection or control.

## Preferred workflow (Background AX first, Drive fallback)

1. **Prefer Background Accessibility (`inspect_elements` → `ax_press` / `ax_type` / `ax_focus`)** for native macOS apps whenever possible: it acts directly on `#N` elements inside the target app **without moving the user's cursor or stealing focus**, and keeps password/secure fields off-limits.
2. **Use `open`** to safely launch an installed macOS app, plain folder, or `http(s)`/`mailto:` link (opens in background by default; foreground in `drive` mode).
3. **Use `mode: "dry_run"`** to validate coordinates, target resolution, and safety-gate verdicts before acting when unsure.
4. **Fall back to Drive mode (`screenshot` → `click`/`type`/`drag`/`scroll`/`keypress`)** only when Accessibility cannot reach the target (canvas, game, custom WebView).

## Safety contract

- Disabled means disabled: when the tool is disabled (`computer.alwaysOn=false` with `computer.enabled` unset/false) or the platform is unsupported, every action including `screenshot` fails with `COMPUTER_DISABLED` and captures nothing.
- Callable only on Apple Silicon macOS (`arm64` darwin); available by default there, with `computer.alwaysOn=false` as the off-switch and `computer.enabled=true` as the manual enable path.
- **Mode ceiling:** `computer.mode` (`auto`, `background`, `drive`, `dry_run`) caps execution. Per-call `mode` can narrow an action (e.g. `dry_run` or `background`) but can never escalate above a stricter user setting.
- **Safety gate:** dangerous shell injection (`curl | sh`, `sudo`, destructive `rm -rf`, etc.), disallowed URI schemes (`file://`, `javascript:`, `ssh://`, etc.), and password/secure text fields (`AXSecureTextField`) are hard-denied. Irreversible actions (quit/close chords `Cmd+Q`/`Cmd+W`, delete/send chords, multi-line typing, risky AX buttons/dialogs like Send/Delete/Pay/Login) require user confirmation. Never try to bypass or obfuscate blocked actions.
- **Kill-switch & user takeover:** the user can stop everything in any mode with **Esc twice within 1 second** or `Control+Option+Command+Escape` (and clear suspension via `/computer resume` in the local TUI). In Drive mode, moving the mouse or pressing a key immediately interrupts the agent (`COMPUTER_USER_TAKEOVER`) for the rest of the current turn until the user's next message. Stop and wait for the user on `COMPUTER_SUSPENDED`, `COMPUTER_USER_TAKEOVER`, `COMPUTER_CANCELLED`, or `COMPUTER_SUPERVISOR_NOT_LIVE`.

## Coordinate contract (Drive actions)

Coordinates are screenshot pixels, not CSS pixels and not normalized fractions. Use the latest successful `screenshot` dimensions and origin/scale metadata as the coordinate frame. Do not guess coordinates outside the screenshot bounds.

For stale-display protection to apply, derive pointer coordinates from a successful screenshot in the same tool session; a screenshot-first `batch` is preferred because later coordinate steps are validated against that screenshot and carry its display epoch into native execution.

## Actions

The model action object uses exact snake_case actions and fields (camelCase fields are rejected):

### Background Accessibility & App Launching
- `inspect_elements` — optional `app` (name, bundle id, or PID; defaults to frontmost app), optional `limit` (1..200, default 80). Returns a numbered `#N` element table and `snapshot_id` (password fields excluded).
- `ax_press` — `element_id` (`#N`), optional `snapshot_id` (defaults to latest session snapshot). Presses the element in the background without moving the cursor.
- `ax_type` — `element_id` (`#N`), `text`, optional `replace` (default `true`; `false` appends), optional `snapshot_id`. Writes text via Accessibility in the background.
- `ax_focus` — `element_id` (`#N`), optional `snapshot_id`. Focuses the element via Accessibility in the background.
- `open` — `target` (installed macOS app name, plain folder name/path, or `http`/`https`/`mailto` URL). Background in `auto`/`background` mode; foreground in `drive` mode; validated-only in `dry_run`.

### Drive (Real Mouse & Keyboard) & Shared
- `screenshot` — capture the enabled desktop.
- `click` — `x`, `y`, optional `button` (`left`, `right`, `middle`).
- `double_click` — `x`, `y`, optional `button`.
- `move` — `x`, `y`, optional `button`.
- `drag` — `x`, `y`, `to_x`, `to_y`, optional `button`.
- `scroll` — `x`, `y`, `scroll_x`, `scroll_y`.
- `type` — `text`.
- `keypress` — `keys` string array.
- `wait` — `ms`.
- `batch` — `actions`: a non-empty array of the single actions above executed in order.

Shared optional fields: `timeout` (seconds), `include_screenshot` (boolean), and `mode` (`"dry_run" | "background" | "drive"`).

## Examples

Inspect and act on a background app without moving the user's cursor:

```json
{
  "action": "batch",
  "mode": "background",
  "actions": [
    { "action": "open", "target": "Notes" },
    { "action": "inspect_elements", "app": "Notes" }
  ]
}
```

Then press or type into element `#3`:

```json
{ "action": "ax_type", "element_id": 3, "text": "meeting notes" }
```

Preview a Drive sequence without injecting input:

```json
{
  "action": "batch",
  "mode": "dry_run",
  "actions": [
    { "action": "screenshot" },
    { "action": "click", "x": 120, "y": 340 },
    { "action": "type", "text": "hello" }
  ]
}
```

## Error recovery

- `COMPUTER_ELEMENT_STALE`: call `inspect_elements` again to refresh `#N` references.
- `COMPUTER_AX_FAILED` / `COMPUTER_ELEMENT_DISABLED`: verify the control state; fall back to Drive mode only if permitted by the active mode.
- `COMPUTER_MODE_RESTRICTED`: stay within background AX/`open` actions or ask the user to allow Drive mode.
- `COMPUTER_SAFETY_DENIED` / `COMPUTER_SECURE_FIELD_BLOCKED` / `COMPUTER_CONFIRMATION_DENIED` / `COMPUTER_CONFIRMATION_REQUIRED`: do not retry or bypass; inform the user.
- `COMPUTER_COORD_INVALID` / `COMPUTER_DISPLAY_STALE`: capture a fresh screenshot and re-derive coordinates.
- `COMPUTER_USER_TAKEOVER` / `COMPUTER_SUPERVISOR_NOT_LIVE` / `COMPUTER_SUSPENDED` / `COMPUTER_CANCELLED`: stop acting immediately and wait for the user (for `COMPUTER_SUSPENDED`, tell the user they can run `/computer resume` when ready).
- `COMPUTER_PERMISSION_REQUIRED`: ask the user to grant only the missing permissions listed in the error.
- `COMPUTER_DISABLED`: do not retry without enabling it on Apple Silicon macOS.
