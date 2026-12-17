# computer

> Native Apple Silicon macOS desktop control supporting background Accessibility element actions, safe target launching, dry-run previews, and supervisor-gated Drive screenshot/input primitives.

## Source

- Entry: `packages/coding-agent/src/tools/computer.ts`
- Safety gate: `packages/coding-agent/src/tools/computer/safety-gate.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/computer.md`
- Renderer: `packages/coding-agent/src/tools/computer/render.ts`
- Native controller: `@sayknow-cli/natives` `ComputerController` (`crates/skc-natives/src/computer/`)

## Availability

`computer` is first-class in the product catalog and discoverable by default on Apple Silicon macOS (`darwin` / `arm64`), with `computer.alwaysOn=false` as the off-switch and `computer.enabled=true` for explicit enablement.

When disabled or unsupported, every action including `screenshot` returns `COMPUTER_DISABLED`. Disabled catalog/listing paths do not construct `ComputerController`, start hotkeys, probe Screen Recording, probe Accessibility, capture screenshots, or expose the callable schema to `search_tool_bm25`.

## Execution modes

Configured via `computer.mode` (`auto` default, `background`, `drive`, `dry_run`) and optionally narrowed per call with `mode`:

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Background AX actions (`inspect_elements`, `ax_press`, `ax_type`, `ax_focus`) and background `open` work without touching the cursor; Drive pixel/keyboard actions are also available as fallback. |
| `background` | Restricts mutations to Accessibility element actions and background `open`; blocks Drive pointer/keyboard takeover (`COMPUTER_MODE_RESTRICTED`). |
| `drive` | Allows all actions including foreground `open` and real pointer/keyboard input, guarded by user-input takeover detection. |
| `dry_run` | Validates coordinates, target resolution, and safety-gate verdicts without posting OS input or launching apps. |

Per-call `mode` can never escalate past a stricter `computer.mode` setting.

## Inputs

The model action object uses an exact snake_case discriminated schema. CamelCase fields are rejected.

### Shared fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | see actions below | Yes | Dispatch action. |
| `timeout` | `number` | No | Maximum action time in seconds. |
| `include_screenshot` | `boolean` | No | Request a bounded post-action screenshot when supported. |
| `mode` | `"dry_run" \| "background" \| "drive"` | No | Optional per-call mode (cannot escalate above user setting). |

### Actions

| Action | Required fields | Optional fields |
| --- | --- | --- |
| `inspect_elements` | none | `app`, `limit`, shared |
| `ax_press` | `element_id` | `snapshot_id`, shared |
| `ax_type` | `element_id`, `text` | `replace`, `snapshot_id`, shared |
| `ax_focus` | `element_id` | `snapshot_id`, shared |
| `open` | `target` | shared |
| `screenshot` | none | shared |
| `click` | `x`, `y` | `button`, shared |
| `double_click` | `x`, `y` | `button`, shared |
| `move` | `x`, `y` | `button`, shared |
| `drag` | `x`, `y`, `to_x`, `to_y` | `button`, shared |
| `scroll` | `x`, `y`, `scroll_x`, `scroll_y` | shared |
| `type` | `text` | shared |
| `keypress` | `keys` | shared |
| `wait` | `ms` | shared |
| `batch` | `actions` | shared |

`button` is one of `left`, `right`, or `middle`.

## Safety gate, kill-switch, and human takeover

- **Global kill-switch & user-only resume:** pressing **Esc twice within 1 second** or `Control+Option+Command+Escape` latches global `Supervisor` suspension in every mode (`background` and `drive`). Run `/computer status` to inspect supervisor state and `/computer resume` in the local TUI to clear suspension (never exposed to model tools or remote ACP). The global `CGEventTap` listener also retries cleanly if Accessibility permission is granted after an initial attempt or if the OS disables the tap.
- **Human input takeover (Drive mode):** synthetic SKC `CGEvent`s are tagged in `kCGEventSourceUserData`; untagged human key presses, clicks, scrolls, drags, or pointer motion exceeding `computer.pointerTolerance` (`standard`, `sensitive`, `assistive`, `off`) immediately abort Drive execution (`COMPUTER_USER_TAKEOVER`) and release held buttons. Takeover stays latched across any follow-up tool calls in the same turn and clears only when the user sends a new genuine prompt (never on synthetic continuations) or runs `/computer resume`. Background AX actions are not interrupted by normal work in other apps.
- **Password / secure field isolation:** `AXSecureTextField` elements and their descendants are excluded from `inspect_elements` and blocked with `COMPUTER_SECURE_FIELD_BLOCKED` on mutation.
- **Deterministic safety gate:** hard-denies shell-obfuscated dangerous commands (`curl | sh`, `sudo`, destructive `rm -rf`, raw disk writes, etc.) and disallowed URI schemes (`file://`, `javascript:`, `ssh://`, etc.); requires user confirmation for quit/close chords (`Cmd+Q`, `Cmd+W`), delete/send chords, multi-line typed text, and risky AX element/dialog targets (with safe back-out button recognition like `Cancel`/`취소`).

## Coordinate contract

`x`, `y`, `to_x`, and `to_y` are screenshot pixels in the latest screenshot coordinate frame. They are not CSS pixels and not normalized fractions. The screenshot result records dimensions, scale, origin, display epoch, and capture id when supplied by native code. Coordinate actions must not clamp invalid coordinates; native code returns `COMPUTER_COORD_INVALID` or `COMPUTER_DISPLAY_STALE` before input when the coordinate/display contract cannot be satisfied.

## Errors

Stable computer error codes include:

- `COMPUTER_DISABLED`
- `COMPUTER_SUSPENDED`
- `COMPUTER_SUPERVISOR_NOT_LIVE`
- `COMPUTER_USER_TAKEOVER`
- `COMPUTER_PERMISSION_REQUIRED`
- `COMPUTER_DISPLAY_STALE`
- `COMPUTER_COORD_INVALID`
- `COMPUTER_CANCELLED`
- `COMPUTER_SAFETY_DENIED`
- `COMPUTER_CONFIRMATION_REQUIRED`
- `COMPUTER_CONFIRMATION_DENIED`
- `COMPUTER_SECURE_FIELD_BLOCKED`
- `COMPUTER_ELEMENT_STALE`
- `COMPUTER_ELEMENT_DISABLED`
- `COMPUTER_APP_NOT_FOUND`
- `COMPUTER_OPEN_NOT_FOUND`
- `COMPUTER_AX_FAILED`
- `COMPUTER_MODE_RESTRICTED`

TS handles settings/platform exposure, mode enforcement, deterministic safety-gate rules, and UX mapping. Native `skc-natives` remains the side-effect authority for supervisor state, human takeover detection, Accessibility re-verification, secure-field blocking, permissions, display freshness, coordinate validation, cancellation, and release-all behavior.

## Rendering

The TUI renderer is bounded and sanitized: it shows mode badge, action, AX target/snapshot or coordinates, scroll/key/wait/open summary, screenshot dimensions/byte count/capture id, safety verdict, supervisor status, and error code. It never renders raw screenshot base64 or typed secrets.
