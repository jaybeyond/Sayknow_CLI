# computer

> Native Apple Silicon macOS desktop control: background Accessibility element actions with stable refs, condition waits, safe target launching, dry-run previews, parallel per-app lanes, and guarded Drive screenshot/input primitives.

## Source

- Entry: `packages/coding-agent/src/tools/computer.ts`
- Runtime helpers (exclusion policy, live target resolution, per-app serialization): `packages/coding-agent/src/tools/computer/runtime.ts`
- `wait_for` conditions and snapshot diff: `packages/coding-agent/src/tools/computer/conditions.ts`
- Branch decider: `packages/coding-agent/src/tools/computer/decider.ts`
- Safety gate: `packages/coding-agent/src/tools/computer/safety-gate.ts`
- Post-action verification, stuck-run guard, and duplicate-send tracker: `packages/coding-agent/src/tools/computer/stuck-guard.ts`
- Per-app operational notes: `packages/coding-agent/src/tools/computer/app-notes.ts` (`<agentDir>/computer/app-notes.json`, `/computer note`)
- Trace recorder/parser and replay: `packages/coding-agent/src/tools/computer/{recording,trace,replay}.ts`, CLI `packages/coding-agent/src/commands/computer.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/computer.md`
- Renderer: `packages/coding-agent/src/tools/computer/render.ts`
- Native controller: `@sayknow-cli/natives` `ComputerController` (`crates/skc-natives/src/computer/`)

## Availability

`computer` is first-class in the product catalog and discoverable by default on Apple Silicon macOS (`darwin` / `arm64`), with `computer.alwaysOn=false` as the off-switch and `computer.enabled=true` for explicit enablement. Linux lists the capability but cannot call it; Windows does not load it.

When disabled or unsupported, every action including `screenshot` returns `COMPUTER_DISABLED`. Disabled catalog/listing paths do not construct `ComputerController`, start hotkeys, probe Screen Recording, probe Accessibility, capture screenshots, or expose the callable schema to `search_tool_bm25`.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `computer.enabled` | `false` | Explicit enable; when set, it wins over `alwaysOn`. |
| `computer.alwaysOn` | `false` | When `computer.enabled` is unset, `false` turns the tool off. Leaving both unset keeps the tool on. |
| `computer.mode` | `auto` | Execution ceiling: `auto`, `background`, `drive`, `dry_run`. |
| `computer.safetyConfirmations` | `true` | `false` skips standard confirm prompts; quit/close/lock/empty-trash/power chords, payment/login/signing/system-power targets, secret-pattern typing, `isolate_start`, `set_display_scope`, and hard denies still apply. |
| `computer.pointerTolerance` | `standard` | Drive takeover sensitivity: `standard`, `sensitive`, `assistive`, `off`. |
| `computer.killSwitchHotkey` | `Control+Option+Command+Escape` | Hotkey shown in stop hints. |
| `computer.capture.excludeApps` | built-in sensitive list | Bundle ids hidden from capture, inspection, element actions, leases, waits, decider input, and traces. |
| `computer.clickVerification` | `when_provided` | `required` refuses coordinate actions that land on a surface without an AX element. |
| `computer.decider.enabled` | `false` | Allows the batch branch decider. |
| `computer.autoScreenshot` | `false` | Post-action screenshot after every live action. |
| `computer.screenshotMaxBytes` | `5000000` | Inline image byte budget (also capped at the 5 MiB provider limit). |
| `computer.auditLog.enabled` | `true` | Appends records to `.computer-audit.jsonl` next to the session file. |
| `computer.screenshotGc.*` | enabled, 12 h stale, 30 min scan | Cleans full-resolution screenshot fallback directories. |

The default `computer.capture.excludeApps` list is `com.apple.keychainaccess`, `com.apple.Passwords`, `com.1password.1password`, `com.agilebits.onepassword7`, `com.bitwarden.desktop`, `com.lastpass.LastPass`, `com.dashlane.dashlanephonefinal`, `org.keepassxc.keepassxc`, `in.sinew.Enpass-Desktop`, and `me.proton.pass.electron`. Bundle IDs match case-insensitively and include dot-separated helpers: `com.example.Vault` excludes `com.example.vault.helper` but not `com.example.Vault2`. This includes recording and replay, even with `--include-text` or `--allow-app`. A malformed list (not an array of non-empty strings) fails closed with `COMPUTER_APP_EXCLUDED`. Changing the list mid-session invalidates cached snapshots, and an action that observes a policy change fails with `COMPUTER_APP_EXCLUDED` ("Exclusion policy changed; inspect again").

`computer.virtualDisplay.enabled` and `computer.liveCapture.enabled` are opt-in (default `false`); when disabled, `isolate_*` and `live_*` actions fail closed with `COMPUTER_FEATURE_DISABLED` and zero native calls.

### Audit log

Each action appends one JSON record to `.computer-audit.jsonl`; `batch` and `parallel` write one record per executed step before the parent record. Records hold structured fields only: action, status, mode, `code`, coordinates, keys, `ms`, app, element/snapshot ids, `open` target, safety verdict, and screenshot dimensions. Observability fields:

| Field | Meaning |
| --- | --- |
| `ref` | Canonical `r1_…` ref the action targeted. Selectors, element text, and typed text are never logged. |
| `lane` | Zero-based `parallel` lane index of a step record. |
| `waitMs` | Elapsed `wait_for` time, including waits that timed out. |
| `excludedAppCount` | Number of entries in the exclusion policy the operation ran under (a count, never the bundle IDs). |
| `deciderCalls` | Decider invocations made by a `batch` (summed across lanes for `parallel`). |

`message` is kept only for successful or disabled records of actions whose text cannot carry Accessibility content; it is omitted for errors and for `inspect_elements`, `ax_*`, `batch`, and `parallel`. A `COMPUTER_APP_EXCLUDED` record drops `app`, `target`, `ref`, and step records. Capture kind and isolation fields are not recorded in this build.

## Execution modes

Configured via `computer.mode` and optionally narrowed per call (and per batch step) with `mode`:

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Background AX actions and background `open` work without touching the cursor; Drive pointer/keyboard actions are also available as fallback. |
| `background` | Blocks Drive pointer/keyboard actions with `COMPUTER_MODE_RESTRICTED`; AX actions, waits, leases, and background `open` still run. |
| `drive` | Allows all actions including foreground `open` and real pointer/keyboard input, guarded by user-input takeover detection. |
| `dry_run` | Resolves targets live, validates coordinates, and reports safety verdicts without posting input, taking leases, or launching apps. |

Per-call `mode` never escalates past a stricter `computer.mode` or an enclosing batch's mode.

## Inputs

The action object is an exact snake_case schema. CamelCase and unknown fields are rejected.

### Shared fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | see below | Yes | Dispatch action. |
| `timeout` | `number` | No | Seconds; default 30, clamped to 1..300. Batch and lane steps share the outer deadline; a step `timeout` can only shorten it. |
| `include_screenshot` | `boolean` | No | Post-action screenshot (subject to the exclusion rule under [Capture](#capture)). |
| `mode` | `"dry_run" \| "background" \| "drive"` | No | Narrows the mode for this call. |

### Single actions

| Action | Required fields | Optional fields |
| --- | --- | --- |
| `inspect_elements` | none | `app`, `limit` (1..200, default 80), `diff_from` (`"last"` or snapshot id) |
| `ax_press` | `ref`, or `element_id` | `snapshot_id` (only with `element_id`) |
| `ax_focus` | `ref`, or `element_id` | `snapshot_id` (only with `element_id`) |
| `ax_type` | target as above, `text` | `replace` (default `true`) |
| `wait_for` | `condition` | `app` |
| `open` | `target` | none |
| `claim` | `app` | `window` (CGWindowID) |
| `release` | `lease` | none |
| `screenshot` | none | `target` (`display` \| `window` \| `region`), `app`, `title_contains`, `x`, `y`, `width`, `height`, `exclude_apps` |
| `click` | `ref`, or `x` + `y` | `button`, `expect`, `capture_id` |
| `double_click` | `x`, `y` | `button`, `expect`, `capture_id` |
| `drag` | `x`, `y`, `to_x`, `to_y` | `button`, `expect`, `capture_id` |
| `move` | `x`, `y` | `button`, `capture_id` |
| `scroll` | `x`, `y`, `scroll_x`, `scroll_y` | `capture_id` |
| `type` | `text` | none |
| `keypress` | `keys` (non-empty) | none |
| `wait` | `ms` | none |

All single actions also accept the shared fields. `button` is `left`, `right`, or `middle`. `capture_id` is validated natively against `FRAME_REGISTRY` (failing with `COMPUTER_DISPLAY_STALE` if evicted, belonging to another display, or if a captured window moved or resized). `keypress` supports modifiers (`cmd`, `ctrl`, `option`, `shift`, `fn`), ANSI letters/digits/symbols, navigation keys, and `f1`–`f20`, holding modifiers with `CGEventFlags` across chords and releasing held keys on abort/error.

### Selectors and refs

- `inspect_elements` prints one row per element with `#N`, role, name, value preview, state, frame, and `ref=r1_…`. Refs match `^r1_[a-zA-Z2-7]{16}$` and come from a structural selector (app, window key, role/identifier/ordinal path); names, values, and coordinates never enter a selector or ref. When a curated or user-configured app note exists (`<agentDir>/computer/app-notes.json`, managed via `/computer note [list|set|delete]`), a short `App note (<bundleId>): …` line is appended to non-diff output for non-excluded apps.
- AX actions take exactly one target: `ref`, or `element_id` (optionally with `snapshot_id`, defaulting to the session's latest snapshot). Mixing both is rejected.
- `click` with `ref` resolves the element live, clicks the center of its frame mapped into primary-display screenshot pixels, and requires the hit-tested element at that point to carry the same verification token.
- `expect` is `{ref}` or `{role?, name?}` with at least one field. Names are compared after trimming, whitespace collapsing, NFKC normalization, and lowercasing against title, label, or placeholder. A mismatch fails with `COMPUTER_TARGET_MISMATCH` and the found role/name.
- `diff_from` compares the new snapshot with a cached earlier snapshot of the same app (native history keeps 8 apps × 4 snapshots) and reports added, removed, and changed refs (fields `name`, `value`, `enabled`, `frame`; never old or new values; at most 60 entries).

### `wait_for` conditions

| `type` | Fields | Holds when |
| --- | --- | --- |
| `element_exists` | `target` | At least one element matches. |
| `element_gone` | `target` | A snapshot was observed and nothing matches. |
| `element_enabled` | `target` | A matching element is enabled. |
| `value_contains` | `target`, `text` (1..200) | A matching non-secure element's value preview contains `text`. |
| `window_exists` | `title_contains?` | The app has a window (whose title contains the text). |
| `app_running` | `app` | The named app resolves through Accessibility. |
| `ax_changed` | none | The app's snapshot differs from the first observation. |
| `all` / `any` | `conditions` (1..8) | Every / some child holds; groups nest at most two levels. |

`target` is `{ref}` or `{role, name?, identifier?}`; string fields are 1..200 characters. Without `app`, snapshot conditions inspect the frontmost app. Polling backs off from 100 ms to 500 ms and gives up with `COMPUTER_WAIT_TIMEOUT` 250 ms before the action deadline (default timeout 30 s). `screen_stable` (`stream_id`, `quiet_ms` 100..60000) and `screen_changed` (`stream_id`) query active in-memory streams started via `live_start` (opt-in `computer.liveCapture.enabled`; fails with `COMPUTER_STREAM_UNAVAILABLE` when no matching stream is active).

### Displays, live streams, virtual display isolation, and indicators

- `list_displays` / `set_display_scope`: enumerate online physical monitors and restrict observation, AX inspection, input, and headed browser actions to one monitor (`COMPUTER_OUT_OF_SCOPE` outside, `COMPUTER_DISPLAY_SCOPE_LOST` on disconnect; always requires confirmation).
- `live_start` / `live_frame` / `live_stop`: opt-in in-memory `ScreenCaptureKit` stream (`computer.liveCapture.enabled`, default off; frames are never persisted to disk).
- `isolate_start` / `isolate_move` / `isolate_stop` / `isolate_status`: opt-in `CGVirtualDisplay` isolation (`computer.virtualDisplay.enabled`, default off; per-start confirmation, mutually exclusive with display scope, write-ahead AX restoration journal).
- Active-window indicator (`computer.indicator.enabled`): click-through, non-activating border overlay derived from active leases, headed browser PIDs, and display scope, excluded from captures and hit-tests.

### `batch`

`actions` holds 1..100 steps run in order. Any step can set `expect_condition` to a `wait_for` condition that checks the current observation once **before** running. A false condition stops the batch (`on_mismatch: "stop"` by default, `COMPUTER_NEEDS_PLANNER`). Use `wait_for` for changes that require polling. A pointer step's `expect` (`{ref}` or `{role?, name?}`) is separate: it still verifies the actual hit target, can be combined with `expect_condition` on the same step, and a target mismatch never triggers a branch. Example of branching on a wait timeout:

```json
{
  "action": "wait_for",
  "app": "Mail",
  "condition": { "type": "element_exists", "target": { "role": "AXButton", "name": "Send" } },
  "on_mismatch": "decide",
  "branches": [
    { "label": "draft closed", "when": "A Mail viewer window is shown without a compose sheet", "actions": [{ "action": "inspect_elements", "app": "Mail" }] }
  ]
}
```

`branches` holds 1..4 entries (`label` 1..80 chars, `when` 1..200 chars, `actions` 1..100 single actions).

### Branch decider

A step with `on_mismatch: "decide"` consults the decider only when its precondition is false or a wait times out, the batch is not `dry_run`, `computer.decider.enabled` is `true`, and fewer than 8 decisions have run in this batch. An ambiguous ref always returns control to the planner without a model call. The decider:

- sees only role and name lines (names truncated to 80 chars) of a fresh inspection of the step's app (up to 80 elements), capped at 12,000 characters; never value previews, dialog text, refs, frames, secure fields, or excluded apps;
- uses the session's logged-in provider small model or live local runtime, never the external TypeSafe backend;
- may only pick one of the planner-written branches or `none`; it never creates actions, coordinates, or text;
- returns nothing on timeout, abort, invalid branches, or any non-exact answer.

A chosen branch's actions are inserted next and run through the normal safety gate, approvals, leases, and mode ceiling. Otherwise the step fails with `COMPUTER_NEEDS_PLANNER`.

### `parallel`

`lanes` holds 1..4 entries of `{app, actions}`; each lane holds 1..100 steps limited to `inspect_elements`, `wait_for`, `ax_press`, `ax_focus`, and `ax_type`. Each lane resolves its app first, scopes `inspect_elements`/`wait_for` to that PID, requires `ref` for AX actions (`COMPUTER_ELEMENT_STALE` otherwise), and rejects refs that resolve outside the lane PID (`COMPUTER_TARGET_MISMATCH`). Lanes on different PIDs run concurrently; lanes resolving to the same PID run one after another. Outside `dry_run`, each lane claims an app lease for its whole run (`COMPUTER_LEASE_UNAVAILABLE` if none) and releases it at the end. Lane failures are reported per lane; one failed lane does not cancel the others.

## Leases

Leases are cross-process, non-blocking `flock` locks in a `0700` per-user directory (`skc-computer-leases-<euid>` in the OS temp dir). Keys are an app lock, a per-window lock, and one global `drive` lock. A live holder is never evicted; the kernel drops a lock when its process exits.

- AX commits take an app/window lease. Drive also takes the global `drive` lease alongside the pointer targets (both ends of a drag) or the frontmost app for keyboard input. Conflicts fail immediately with `COMPUTER_APP_BUSY` or `COMPUTER_DRIVE_BUSY`.
- Allowed actions acquire inside the native commit. Actions requiring confirmation reserve immediately before their prompt, not while waiting for a turn or when no prompt is available. Declining or failing the action releases only newly acquired leases.
- Automatic leases are released when the agent run ends; explicit `claim` leases stay until `release` or session disposal. A kill-switch stop also releases leases.
- `claim` and `release` report "Would claim/release" in `dry_run`. Excluded apps are refused before locking.

## Guarded native contract

TypeScript resolves each target live (`resolveTarget`), evaluates the safety gate on the resolved element, then calls native code with a `ComputerGuard` (`owner`, verification `tokens`, effective exclusion list, optional `capture_id`). For a confirmation or parallel lane, `leases` names the existing reservations to validate without reacquiring. Native code is the side-effect authority:

- Input methods refuse without a guard (`COMPUTER_GUARD_REQUIRED`), check permissions and the supervisor, validate the lease, and re-hit-test every pointer point (drag: both ends) against the guard tokens. Keyboard input refuses an excluded frontmost app. Any failure posts zero input.
- `commitAx` re-resolves the element (exclusion checked before any AX read), validates the app/window lease, and compares the token before pressing, focusing, or typing.
- Hit-tests use a 500 ms AX messaging timeout with one internal retry. No answer (timeout, unresponsive app, AX error) is `COMPUTER_TARGET_UNVERIFIABLE` and the click is not sent. A window- or app-level hit is a surface: it runs under `clickVerification: when_provided` unless `expect` or a `ref` was given, and is refused under `required`.
- The tool never retries a click. If the action deadline passes while a hit-test is still running, the call returns `COMPUTER_CANCELLED` and the late result takes no lease and posts no input.
- Known gap: the final hit-test and the HID post are separate native calls, so a target swapped in between is not detected.

## Capture

On macOS 14+, `screenshot` (`target: "display"` default, `"window"` with `app` and optional `title_contains`, or `"region"` with logical `x`/`y`/`width`/`height`), `include_screenshot`, and `computer.autoScreenshot` run natively through `ScreenCaptureKit` (`ComputerController.capture`) with an `SCContentFilter` excluding `computer.capture.excludeApps` (plus any per-call `exclude_apps` and active indicator overlay helper PIDs). Every captured frame is stored in a bounded native `FRAME_REGISTRY` (16 entries) so subsequent pointer actions can pass `capture_id` to verify the display and window geometry did not move.

On macOS <14, filtered or targeted (`window`/`region`) capture fails closed with `COMPUTER_CAPTURE_UNSUPPORTED_OS`; unfiltered full-display capture via legacy CoreGraphics is permitted only when `computer.capture.excludeApps` is empty. Opt-in in-memory streams (`live_start`/`live_frame`/`live_stop`) and `CGVirtualDisplay` isolation (`isolate_*`) require macOS 14+ and their respective feature flags (`computer.liveCapture.enabled`, `computer.virtualDisplay.enabled`).

Inline images are resized to at most 1568 × 1568 and the `computer.screenshotMaxBytes` budget; the full-resolution PNG is written to a `0700` temp directory as a `0600` file and its path is reported.

## Safety gate, kill-switch, and human takeover

- **Global kill-switch & user-only resume:** **Esc twice within 1 second** or `Control+Option+Command+Escape` latches global suspension in every mode. `/computer status` shows supervisor state and the active recording; `/computer resume` in the local TUI clears suspension (never exposed to model tools or remote ACP).
- **Human input takeover (Drive mode):** untagged human key presses, clicks, scrolls, drags, or pointer motion beyond `computer.pointerTolerance` abort Drive execution (`COMPUTER_USER_TAKEOVER`) and release held buttons. Takeover stays latched for the rest of the turn and clears on the user's next genuine prompt or `/computer resume`. Background AX actions are not interrupted by normal work in other apps.
- **Secure fields:** `AXSecureTextField` elements and descendants are never listed, never matched by conditions, and blocked with `COMPUTER_SECURE_FIELD_BLOCKED`; a snapshot containing one blocks the action.
- **Deterministic safety gate:** hard-denies shell-obfuscated dangerous text (`curl | sh`, `sudo`, destructive `rm -rf`, raw disk writes, etc.), `open` schemes other than `http`, `https`, `mailto`, and secure fields (targeted or currently focused via `focusedElement`). Always requires confirmation even with `computer.safetyConfirmations=false` for quit/close/lock chords (`Cmd+Q`/`Cmd+W`), Empty Trash (`Shift+Cmd+Delete`), system power chords, API keys/tokens/private keys typed into normal fields, `isolate_start`/`set_display_scope`, and payment/login/signing/system-power targets or dialogs. Also confirms delete/send chords, plain `Delete` outside text fields, plain `Return` on focused action/launch buttons or risky dialogs, typed line breaks, duplicate message sends within 60 s, and risky targets across English, CJK, and European Latin labels (with localized back-out buttons like `Cancel`/`취소`/`Annuler`/`Abbrechen` exempt). Without an interactive UI, a confirm verdict fails with `COMPUTER_CONFIRMATION_REQUIRED`.
- **Post-action verification & stuck-run early stop:** `ax_type` verifies post-write `AXValue` readback (catching silent drops and duplicated writes without echoing raw text), `ax_focus` verifies `AXFocused`, `ax_press` on `AXCheckBox` verifies toggle state changes, and Drive `type` verifies focused text-field updates and focus retention via `focusedElement` (`COMPUTER_VERIFY_FAILED`). Repeating an identical action 3 times without observed UI progress or producing 3 consecutive unchanged observations aborts early with `COMPUTER_STUCK_RUN`.

## Coordinate contract

`x`, `y`, `to_x`, and `to_y` are primary-display screenshot pixels in the latest screenshot frame, not CSS pixels or normalized fractions. Coordinates outside that frame fail with `COMPUTER_COORD_INVALID`; native code also returns `COMPUTER_DISPLAY_STALE` when the display changed since the screenshot. Invalid coordinates are never clamped.

## Recording and replay

- `/computer record start <name> [--include-text]`, `record stop`, `record list`, `record delete <name>` manage one recording per process, owned by the session that started it. Traces are `skc-computer-trace/1` JSONL files at `<agentDir>/computer/traces/<name>.trace.jsonl` (`0600`), capped at 5,000 steps and 5 MiB.
- Successful AX commits, `wait`, and Drive input steps are recorded. Observation actions and leases are skipped. `ax_press`, `ax_focus`, `ax_type`, and `click` on a verified element keep the selector and token; `wait` keeps `ms`. Other Drive inputs and failed input attempts leave non-replayable markers. Excluded steps keep only their position and the `excluded` marker. Screenshots are never stored. Typed text becomes a numbered parameter unless `--include-text` is given, and secure-field text is never stored.
- `skc computer replay <trace> [--dry-run] [--param-file file.json] [--allow-app <bundle id>]... [--report json]` replays without an LLM. It shows target apps and step count, then needs `--allow-app` for every app or an interactive yes. Per-action approvals still apply. Parameters come from `--param-file` or `SKC_COMPUTER_PARAM_<N>`. Each step polls up to 10 s for a unique live match with the recorded token. Exit codes: `0` success, `1` the live UI differs (`COMPUTER_REPLAY_MISMATCH` and related codes), `2` validation, consent, or unsupported-step failure.

## Errors

Stable computer error codes include:

- Availability and supervisor: `COMPUTER_DISABLED`, `COMPUTER_UNAVAILABLE`, `COMPUTER_SUSPENDED`, `COMPUTER_SUPERVISOR_NOT_LIVE`, `COMPUTER_USER_TAKEOVER`, `COMPUTER_CANCELLED`, `COMPUTER_PERMISSION_REQUIRED`
- Policy and safety: `COMPUTER_APP_EXCLUDED`, `COMPUTER_MODE_RESTRICTED`, `COMPUTER_SAFETY_DENIED`, `COMPUTER_CONFIRMATION_REQUIRED`, `COMPUTER_CONFIRMATION_DENIED`, `COMPUTER_SECURE_FIELD_BLOCKED`
- Targets & verification: `COMPUTER_ELEMENT_STALE`, `COMPUTER_ELEMENT_DISABLED`, `COMPUTER_ELEMENT_AMBIGUOUS`, `COMPUTER_TARGET_MISMATCH`, `COMPUTER_TARGET_UNVERIFIABLE`, `COMPUTER_APP_NOT_FOUND`, `COMPUTER_OPEN_NOT_FOUND`, `COMPUTER_AX_FAILED`, `COMPUTER_VERIFY_FAILED`, `COMPUTER_STUCK_RUN`
- Coordinates and keys: `COMPUTER_COORD_INVALID`, `COMPUTER_DISPLAY_STALE`, `COMPUTER_UNKNOWN_KEY`
- Capture, scope, and features: `COMPUTER_CAPTURE_UNSUPPORTED_OS`, `COMPUTER_CAPTURE_TARGET_NOT_FOUND`, `COMPUTER_WINDOW_AMBIGUOUS`, `COMPUTER_OUT_OF_SCOPE`, `COMPUTER_DISPLAY_SCOPE_LOST`, `COMPUTER_DISPLAY_NOT_FOUND`, `COMPUTER_DISPLAY_AMBIGUOUS`, `COMPUTER_STREAM_LIMIT`, `COMPUTER_STREAM_UNAVAILABLE`, `COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE`, `COMPUTER_VIRTUAL_DISPLAY_FAILED`, `COMPUTER_FEATURE_DISABLED`
- Waits and planning: `COMPUTER_WAIT_TIMEOUT`, `COMPUTER_WAIT_INVALID`, `COMPUTER_STREAM_UNAVAILABLE`, `COMPUTER_NEEDS_PLANNER`
- Leases and guard: `COMPUTER_APP_BUSY`, `COMPUTER_DRIVE_BUSY`, `COMPUTER_LEASE_UNAVAILABLE`, `COMPUTER_GUARD_REQUIRED`
- Replay: `COMPUTER_TRACE_INVALID`, `COMPUTER_REPLAY_MISMATCH`, `COMPUTER_REPLAY_UNSUPPORTED_STEP`

## Rendering

The TUI renderer is bounded and sanitized: it shows mode badge, action, AX target/snapshot or coordinates, scroll/key/wait/open summary, screenshot dimensions/byte count/capture id, safety verdict, supervisor status, and error code. It never renders raw screenshot base64 or typed secrets.
