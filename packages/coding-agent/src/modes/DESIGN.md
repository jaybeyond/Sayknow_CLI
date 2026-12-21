# Modes TUI design system

## Workflow branch and sources

This surface uses the **extract existing system first** branch from
[`docs/ui-design-visual-qa.md`](../../../../docs/ui-design-visual-qa.md). The
rules below are extracted from the current settings selector and shared TUI
components; they are first-party implementation guidance, not a third-party
reference or a screenshot substitute.

Source material:

- `components/settings-selector.ts` and `components/settings-defs.ts`
- `components/provider-onboarding-selector.ts` and `components/dynamic-border.ts`
- the status-line custom editor embedded in `components/settings-selector.ts`
- `../theme/theme.ts` and `../shared.ts`
- `packages/tui/src/components/tab-bar.ts`, `settings-list.ts`, `select-list.ts`,
  and `input.ts`

## Existing visual grammar

### Tokens and theme roles

- **Foreground roles:** use `accent` for the active cursor, active setting
  label/value, titles, and the Settings label; `text` for ordinary active-tab
  content; `muted` for inactive tabs and secondary values; `dim` for
  descriptions, navigation hints, and unavailable preview text; `border` for
  structural rules. The selector must use semantic theme roles rather than
  hard-coded SGR values.
- **Selection:** the active tab is bold `text` on `selectedBg`; a selected list
  row has an `accent` cursor and accent label/value. Selection remains
  distinguishable by cursor, reverse/background treatment, and its position,
  not color alone.
- **Symbols:** Unicode defaults include `❯` for the navigation cursor and
  `─` for the sharp horizontal rule. The ASCII preset supplies `>` for the
  cursor and ASCII box/separator alternatives. A no-color render removes SGR
  styling but retains textual state, cursor, selection, and action labels.
- **Typography and density:** terminal cells are the grid. Current selector
  titles are bold, one line; ordinary list rows are one line; descriptions are
  indented two spaces and are secondary. Do not invent rounded cards, shadow,
  or pixel-like padding. Preserve the compact one-cell vertical rhythm used by
  `Spacer(1)`.
- **Contrast and punctuation:** `dim` and `muted` must stay at or above 4.5:1
  against the theme background, because hints and descriptions carry real
  information. Product copy uses no em dash; use a colon, comma, or period.
  Two kinds of text keep their wording: model-facing text (prompts, tool
  descriptions, tool results) and pinned contracts such as the manual-viewport
  notice `New output — type to follow` and the daemon result head line.
  Icons are monochrome Unicode glyphs tinted by a theme role, never color emoji.
- **One home per fact:** model, place, branch, and version belong to the status
  line. The welcome card shows only the build label, plus a choose-model call to
  action when no model is set. The idle composer placeholder shows only the
  newline hint; busy delivery keys (`Steer`, `Queue`) appear only while busy.
  Status-line values carry their own label: the context percentage is prefixed
  with the context icon and subscription billing reads `subscription`.
- **Chrome text is localized:** settings titles, tab hints, footer hints,
  boolean values (`on`/`off`, stored as `true`/`false`), setting labels, and
  composer actions resolve through `t()`/`td()`; the `tui` package takes them as
  optional theme fields with English fallbacks.
- **Tables:** markdown tables draw a rule between body rows only when some row
  wraps; single-line rows read from column alignment alone.

### Launch screen

Use the existing design system. A one-line Sayknow-CLI wordmark anchors the launch screen; the recent-session list is the primary content, not the brand or release note. Keep build metadata quiet and omit it as a unit when it does not fit. Align the list, release note and shortcuts to the same left edge; secondary information yields before recent sessions as the terminal gets shorter. On narrow terminals, keep complete shortcut labels rather than cutting a chord or its explanation in half. Preserve the keyboard selection cursor and band, the session picker, and the missing-model action. Use theme roles and the existing color-only intro; do not add layout motion.

Omit the recent-session section when empty. Keep missing-model startup guidance on one row with its configured keyboard action; detailed setup belongs in the model/provider picker. The normal status line prioritizes model, workspace, and context; version and contextual shortcuts yield first. Fallback notices state the reason without raw provider errors. Collapsed passive tool results use a quiet one-line summary; expanding restores the full renderer, and interactive prompts stay visible.

The update notice is one unboxed transcript row. It shows the available version and the update command; narrow terminals drop the command as a unit before truncating the version notice.

### Frame and navigation anatomy

The existing settings selector is a vertically stacked frame:

1. a `DynamicBorder` renders a full-width sharp horizontal rule in `border`;
2. the localized `Settings:` title and tab strip share one row; brackets mark
   the active tab even without color;
3. one blank spacer row separates navigation from content;
4. the selected tab content renders; and
5. the same border closes the frame.

The settings tab strip keeps the active tab in view and shows contiguous neighbors
when space allows. Ellipses indicate tabs outside the visible range. Tab/Right
and Shift+Tab/Left still cycle through every tab. The main list footer names the
Tab shortcut and Escape closes the settings panel.

`SettingsList` uses a two-column row: cursor/indent, a label padded to a
visible-width-aligned column capped at 30 cells, two spaces, then a truncated
value. The selected row uses the themed cursor; unselected rows reserve two
spaces. It centers the selected item inside its `maxVisible` window, reports
scroll position as `(current/total)`, places a blank row before the selected
item description, and ends with the dim
`Tab to switch · Enter change · Esc close` hint on the main panel. Hosts that need stable height
reserve fixed description rows; the status-line custom editor reserves two.

Submenus are a content replacement, not a modal overlay: a bold accent title,
optional muted description, optional preview, a spacer, a select/list control,
and a dim return hint. The status-line custom editor demonstrates the expected
pattern for a transactional draft: live preview while editing; explicit
**Save** and **Cancel and restore** actions; save only commits the draft;
cancel restores the prior preview.

Provider onboarding is the smaller framed-list variant: border, spacer, bold
title, muted explanatory line, spacer, cursor list with each description
indented four spaces, guidance, spacer, border. It establishes the expected
empty space and list density for an operational setup flow.

### Focus, cursor, keyboard, and input behavior

- Up/Down wrap within selector lists. Enter and Space activate the current
  action. Escape follows the current component's cancel path before the parent
  is allowed to close.
- The parent routes Tab/Left/Right to the tab bar except while a text input is
  active. Text entry owns arrow keys and Tab in that state.
- `Input` has a visible `> ` prompt, a zero-width hardware cursor marker only
  while focused, and inverse video on the current grapheme. It horizontally
  scrolls to keep the cursor grapheme visible, including wide graphemes.
- Input normalizes to NFC, moves/deletes by grapheme cluster, supports word
  navigation, undo, kill/yank, bracketed paste, and replaces pasted tabs while
  removing line breaks. Notification secrets will use the dedicated masked
  input from Work item 6; they must never appear in list values, descriptions,
  previews, artifacts, or logs.
### Shortcut labels and binding authority

Keybinding configuration is a portable canonical grammar: textual key IDs use `ctrl`, `alt`, `shift`, and `super` plus a key name (for example, `ctrl+p` or `alt+enter`). Do not serialize or require display-only labels. Runtime UI renders those IDs through the shared formatter for its explicit platform context; macOS uses MacBook-style glyphs (`⌃`, `⌥`, `⇧`, `⌘`, `↩`, `⎋`, `⇥`, `⌫`, `⌦`, and arrow glyphs) while other platforms use textual labels. A glyph is never configuration syntax.

Static onboarding and generated documentation have authority only over shipped defaults. Keep generated tables host-independent by showing canonical textual IDs, not the capture host's labels. The runtime `KeybindingsManager` owns the effective binding set after user remaps and extensions load; `/hotkeys` and runtime hints must render that effective set with the platform context injected by their host. Do not let a static onboarding hint imply that it reflects remaps.

### Status, errors, confirmation, and disabled work

Operational status is concise, textual, and adjacent to the action/list that
caused it. Success, warning, error, pending/running, disabled, blocked, and
aborted states use the themed status symbols when available, but also name the
condition in prose. Error guidance states the safe recovery action without
showing credentials. Confirmations are explicit focused choices; destructive
remove/disable actions are never the default side effect of navigation.

Guidance the user must act on (for example the subagent await-timeout
"inspect before cancelling" instruction) wraps to the terminal width instead of
being clipped to one preview line, so the action survives narrow terminals. It
stays bounded: at most 12 wrapped rows, the last ending in `…` if cut.

A non-cancellable action visibly locks navigation and names the reason. A
cancellable action names cancellation while it is pending, aborts on exit, and
must not render a late completion after disposal. This follows the selector's
existing preview/cancel ownership rather than adding a parallel focus model.

### Motion, no-motion, and depth

The selector has no required animation, easing, shadows, or overlay depth.
State changes are discrete renders. Pending work may use a static pending or
running symbol and textual progress; it must be equally understandable with
reduced motion or no motion. Do not add a spinner whose frame is the only
signal of progress.

### Accessibility and international text

- Never rely on hue, Unicode-only iconography, or an animated spinner as the
  sole indication of selection, severity, progress, or confirmation.
- Keep keyboard affordances visible in the persistent hint and retain a clear
  selected cursor in ASCII/no-color output.
- Measure clipping and alignment with ANSI-aware terminal-cell width helpers;
  do not use JavaScript string length for CJK layout.
- Preserve NFC in editable values. Use grapheme-aware cursor and deletion
  behavior. When CJK or mixed CJK/Latin prose wraps, break between semantic
  phrases/actions, never through an action label, a status name, a masked
  secret marker, or a short code/config identifier. CJK semantic wrapping
  defects block visual QA.

## Responsive contract

The canonical visual-QA viewports are **80×24**, **120×36**, and **160×48**
terminal cells. Captures include the whole terminal surface for each state.

- **80×24:** prioritize the selected action, one-line status, and navigation
  hint. The final Settings tab bar including Notifications must occupy no more
  than four rendered lines, leaving at least 14 rows between the tab spacer and
  closing border. The selected action, its one-line status, and one-line hint
  must be simultaneously visible in that content budget. Long guidance wraps
  only in its allocated body region; the list scrolls rather than pushing the
  focused action below the frame.
- **120×36:** retain the same anatomy and show the summary, active action list,
  status, and localized sample without clipping. Use the additional height for
  description/guidance, not decorative whitespace.
- **160×48:** retain the same hierarchy and terminal density while exposing the
  full status/help detail and all relevant scroll positions. It is not a
  different desktop layout.

## Notifications editor contract (Work item 7 consumer)

The Notifications editor will be a directly hosted `Notifications` tab, not a
`SettingItem.submenu`. It preserves the frame above and owns its lifecycle.
Its body is ordered as:

1. a concise global/session/runtime summary;
2. an actionable list (configure/reconfigure, global enable/disable,
   session on/off, health, test, recovery, reconnect, and adapter-local remove
   where applicable);
3. one focused status/progress or confirmation region;
4. contextual localized guidance; and
5. a persistent keyboard/navigation hint.

Masked credential entry is a dedicated focus state, never a generic text
setting. Pairing is cancellable; save, health probe, test, recovery, and
reconnect are guarded as specified by the product plan. Tab navigation must
abort and await a cancellable pairing before switching; it must remain locked
for guarded work. Completion after disposal is ignored.

The showcase fixture and capture script render the live
`SettingsSelectorComponent` Notifications tab with in-memory operations and a
fixed clock. Captures are deterministic visual evidence for the product screen;
they must never fall back to placeholder text or bypass the real editor render.

## Canonical showcase states

These identifiers are stable external visual-QA contract values. Do not rename,
combine, or substitute them.

| State ID | Required condition represented |
| --- | --- |
| `home-unconfigured` | No configured notification destination. |
| `home-configured-inactive` | Credentials/configuration exist; current session is inactive. |
| `home-runtime-active` | Current session endpoint is active. |
| `home-local-off` | Current session is explicitly locally disabled. |
| `home-env-off` | Environment hard-off suppresses the surface/runtime. |
| `home-env-on` | Explicit environment opt-in enables the current session. |
| `home-discord-only` | Global Discord configuration without Telegram setup. |
| `home-slack-only` | Global Slack configuration without Telegram setup. |
| `setup-provider` | Provider choice is focused. |
| `setup-chat-entry` | Telegram chat ID field is focused. |
| `setup-token-entry` | Masked Telegram token field is focused. |
| `setup-validating` | Token/destination validation is pending. |
| `setup-threaded-warning` | Threaded mode compatibility warning is visible. |
| `setup-pairing` | Cancellable private-chat pairing/discovery is pending. |
| `setup-review` | Sanitized setup choices await explicit save. |
| `saving` | Durable atomic save is in progress and guarded. |
| `health-probing` | Non-cancellable health probe is in progress and guarded. |
| `health-ok` | Health report is successful. |
| `health-warning` | Health report contains a recoverable warning. |
| `no-health-load` | Health data is unavailable and reload guidance is visible. |
| `testing` | Notification delivery test is in progress and guarded. |
| `recovering` | Recovery action is in progress and guarded. |
| `reconnecting` | Reconnect action is in progress and guarded. |
| `navigation-locked` | A guarded operation explains why Tab/Escape cannot leave. |
| `confirmation-remove` | Adapter-local Telegram removal awaits confirmation. |
| `confirmation-disable` | Global disable awaits confirmation. |
| `success` | A completed operation has concise success copy. |
| `preferences` | Notification preferences are visible and editable. |
| `error` | A sanitized operation failure has recovery guidance. |
| `foreign-blocked` | A foreign/unknown daemon identity blocks activation safely. |
| `blocked-restore-retain` | A blocked post-save identity race requires Restore or Retain before navigation. |
| `cancellation` | A cancellable setup/pairing action was cancelled and restored. |
| `narrow-cjk` | Narrow localized CJK content exercises semantic line wrapping. |
| `narrow-scroll` | Narrow viewport content exercises vertical scrolling and focus visibility. |

## Deterministic showcase and capture matrix

`test/fixtures/tui/notifications-settings-showcase.ts` is the source of truth
for the canonical states, localized English/Korean/Japanese/Chinese content,
viewports, and matrix. The required capture command is:

```sh
bun packages/coding-agent/scripts/capture-notifications-settings-showcase.ts --output .skc/qa/issue-2050-notifications
```

The baseline consists of every canonical state at `80x24`, `120x36`, and
`160x48` using `unicode-color`: **34 × 3 = 102** entries. Add exactly these
ASCII/no-color variants:

- `home-configured-inactive/80x24/ascii-no-color`
- `health-warning/80x24/ascii-no-color`
- `foreign-blocked/120x36/ascii-no-color`
- `confirmation-remove/80x24/ascii-no-color`

Add exactly these targeted narrow Unicode variants at `48x36`:

- `narrow-cjk/48x36/unicode-color`
- `narrow-scroll/48x36/unicode-color`

The expected manifest count is therefore **108 = (34 × 3) + 4 + 2**. Every key
is `{state_id}/{viewport}/{render_mode}`. Each entry directory contains
`terminal.txt`, `terminal-ansi.txt`, `terminal.html`, and `metadata.json`; the
root `manifest.json` lists all 108 entries and the SHA-256/byte length of every
entry file. Metadata records replay source, terminal size, fixed fixture
capture timestamp, rendering assumptions, wrapping policy, and capture mode.

Regenerate captures, inspect all relevant scroll positions, and obtain an
independent-review receipt at
`.skc/qa/issue-2050-notifications/independent-review.json`. The reviewer must
not be the implementing executor. That receipt must use the plan's schema and
record both manifest counts as 108 plus CJK review results.

No raw third-party design corpus, screenshot, or reference asset is stored by
this workflow.

## Composer input row

The composer is a borderless rail row on the `userMessageBg` band. The draft
can use the full text area without reserving space for action buttons. The
configured submit key sends the draft; while busy it steers or queues according
to the current mode. Typing `@` still opens file completion, and paste works
as before. Placeholder hints that do not fit drop whole `·` entries from the
end, down to the bare `Type your message` lead; a key hint is never cut mid-label.
The live subagent activity strip is a passive direct child immediately after the
composer, so it is part of the existing pinned suffix rather than an overlay. It
renders only active children, has no focus behavior, and uses at most three rows;
the final row becomes `+N more active subagents` when needed. Labels are sanitized
and ANSI-aware cell-truncated, including CJK text. Context usage is never shown as
completion. Open-ended work shows current activity and elapsed time instead.
Progress refreshes coalesce in a non-resetting 250 ms window; terminal lifecycle
changes are reflected immediately and identical visible rows do not trigger a
redraw. `Ctrl+S` opens the detailed observer; in tmux, `s` opens a read-only
split of the selected live execution without rerunning or cancelling it.

## Sticky transcript viewport contract

Live mode remains in natural terminal flow. Entering manual history makes the
application-owned transcript lane scrollable while the status line and every
later direct composer child are a fixed suffix at the bottom. PageUp/PageDown
move by the transcript capacity; the wheel remains three rows. A focused editor
keeps focus, and ordinary editor input or paste follows live before processing
that input.

Manual output has one bounded boolean indication, exactly **`New output — type
to follow`**. It is not a count. New visible agent/tool/extension output may set
it while manual; reflow, transient chrome, reconciliation, and user input may
not. Following clears it only after a successful live repaint. Manual-era output
is authoritative in the application transcript but is never retroactively
replayed into native host scrollback; subsequent ordinary live output follows
normal host behavior.

The transcript is the only selectable coordinate space. Pinned status/composer
chrome, notices, blank rows, and overlays never enter selection or copied text;
CJK selection clamping remains directional and grapheme/cell aware. Under
constrained height the notice drops first, then decorative pet and low-priority
hooks. Focused editor/cursor, status, and normal hooks outrank those rows; zero
transcript capacity is valid and must not corrupt cursor geometry.

At narrow widths use ANSI-aware terminal-cell measurement. ASCII/no-color keeps
textual state without SGR. Korean, Japanese, Chinese, and mixed CJK/Latin prose
must wrap at semantic phrase boundaries, never through an action/status label or
short identifier; a semantic CJK break is a visual-QA failure.

### Sticky viewport deterministic visual QA

`test/fixtures/tui/sticky-viewport-showcase.ts` is a fixed-clock, no-network,
first-party harness that starts the production `TUI` over a `VirtualTerminal`.
It constructs transcript, status, hooks, and the real composer as children,
then drives the live/manual viewport path before capturing the terminal frame.
Capture with `bun packages/coding-agent/scripts/capture-sticky-viewport-showcase.ts
--out .skc/qa/sticky-viewport-<run>` and verify with the paired `--root` script.
The immutable matrix has exactly 20 keys: `live-overflow`, `manual-history`,
`manual-new-output`, `multiline-editor-hooks-pet`, `capacity-many`,
`capacity-one`, `capacity-zero`, and `selection-boundary` at both 80x24 and
120x36 Unicode/color; plus `manual-new-output/80x24/ascii-no-color`,
`capacity-zero/48x10/ascii-no-color`,
`multiline-editor-hooks-pet/48x10/unicode-color`, and
`narrow-cjk/48x10/unicode-color`. Do not add or replace a manual-follow case.

Each key has only `terminal.txt`, ANSI-preserving `terminal-ansi.txt`, `terminal.html`, and `metadata.json`; the manifest records SHA-256 and byte length. Per-key metadata binds immutable font/render assumptions and the ANSI-aware wrapping/truncation policy. `VirtualTerminal` reconstructs ANSI from visible xterm cells, including cell padding, palette/RGB colors, attributes, and inverse video; plain text is always the stripped reconstruction. The verifier owns an independent literal 20-key oracle and fails closed unless stripped ANSI equals text, `terminal.html` equals the exported canonical `ansiToHtml(terminal-ansi.txt)` byte-for-byte (including its complete document envelope and global CSS), HTML independently preserves the ANSI style-run text, every retained row has the exact `Bun.stringWidth` cell width (including trailing spaces), and `ansi_mode` agrees with required Unicode color SGR or ASCII/no-color output. Every metadata entry has exact CJK phrase-boundary metadata: the narrow-CJK key has only the three canonical boundaries in order and every other key has `[]`. Manual captures prove successful production wheel and PageUp paths and retain observable historical transcript-row evidence. It validates exact payload paths (no duplicates or traversal), immutable source/output revisions, state/status/suffix order, notice cardinality, capacity, actual mouse-copied transcript-only selection, composer, CJK, and provenance invariants. `review-input.json` binds the exact manifest digest, capture author/executor identity, acceptance/design versions, required artifacts, narrow-CJK boundaries, and deterministic host matrix. `--require-independent-review` requires an attestation with an exact root key set; exact per-key result and artifact-check key sets; exact defect `{ description, accepted }` keys with a trimmed, nonblank description; canonical trimmed reviewer identity distinct from both bound identities; the independent-terminal-reviewer role; fixture revision; expected and observed counts of 20; exact checked keys; accepted per-key artifact-check/notes results; accepted artifact/CJK/host decisions; bound digest; and final `accept`. Any malformed, incomplete, or extra attestation content fails closed.

## Activity map side pane

A read-only pane beside the transcript that answers "where is the agent working
now". It borrows the station-map idea of `alexeyw/lot-map` (MIT, reference
only; no code or assets copied). It shares the right-hand split with the IRC
sidebar: one pane at a time, toggled by `app.activityMap.toggle` (`alt+m` or
the command palette) or `/activity`, enabled by `activityMap.mode = off | on | open` (default `on`:
available, closed at start; `open` opens it at start).

### Anatomy

Top to bottom, never wrapped:

1. **Title row** - translated title (bold `text`) left, running count right
   (omitted at 0).
2. **Map block** (map mode only) - 36 x 7 cells, fixed; a wider pane does not
   stretch it. The core is the focal object: `Model`, the context percentage,
   a 6-cell context bar, and `●` while a model request streams or
   auto-compaction runs.
3. **Station strip** (rows mode only) - used stations, failing first, then
   running, then by session total; at most two rows, overflow as `+N`. The
   strip has no glyph column, so every running station shows `×N` even at 1,
   after `!N` when it also has errors (`Network !2 ×1`). Rows mode never shows
   the current model or context level (the status line owns them); model IDs
   appear only in `◆` feed rows.
4. **Now row** - the newest running call `● Station · name` plus `+N`. With no
   tool call running, `● Model · request` while a model request streams or
   `● Model · compaction` while auto-compaction runs; otherwise the dim
   translated idle text.
5. **Feed** - at most 16 visible rows (64 kept after folding):
   `● running`, `· done`, `✕ failed`, `◆ model change`. Finished rows (by end
   time) come first, then running rows (by start time). Consecutive finished
   rows of one station fold into the newest name plus `+N`; failed and model
   rows never fold. Running rows are never pushed out and take at most half of
   the visible feed; extra running calls fold into `+N` on the last one.

Map block column table (rows r2-r5; every row is exactly 36 cells):

| Columns | Content |
| --- | --- |
| 0-6 | left label (left-aligned, padded) |
| 7 | space |
| 8 | left glyph |
| 9-11 | left count (right-aligned) |
| 12-13 | left spoke |
| 14 | core left wall or junction |
| 15-20 | core interior |
| 21 | core right wall or junction |
| 22-23 | right spoke |
| 24-26 | right count (left-aligned) |
| 27 | right glyph |
| 28 | space |
| 29-35 | right label (left-aligned, padded) |

r0 holds `You`: label right-aligned in columns 10-16, glyph at 18, count at
20-22. r1 is `┌───┴──┐` and r6 is `└──────┘` in columns 14-21 (junction at
18, `┸` when the You spoke is heavy). Left stations: Files, Shell, Network,
Browser. Right stations: Memory, Agents, Skills, Hooks.

```
              You ○ 3
              ┌───┴──┐
Files   ● 41━━┥Model ├──2  ○ Memory
Shell   ● ×2──┤ 42%  ┝━━7  ○ Agents
Network ✕ !1──┤███░░░├──3  ○ Skills
Browser ·   ──┤  ●   ├──   · Hooks
              └──────┘
```

### States and tokens

- Glyph priority: running `●` > error `✕` > used `○` > unused `·`.
- Count cell: errors `!N` (`!9+`) > concurrency of 2 or more `×N` (`×9+`) >
  session total (blank at 0, `1k+` above 999).
- Spokes: thin `──` with walls `┤`/`├` for totals 1-4 (dim at 0); heavy `━━`
  with walls `┥`/`┝` from 5.
- Theme roles only, no literal SGR: title `text` bold, running `accent`,
  used/done `muted`, unused/separators/idle `dim`, errors `error`, model change
  `warning`, structure `border`, context level via the status-line context
  threshold color.
- State is never color-only: glyph shape and `!N`/`×N` text always carry it.
  The `ascii` symbol preset uses `*` running, `x` error, `o` used, `.` unused,
  `#` model change, `--`/`==` spokes, `|` walls, `+` corners, `#`/`.` bar,
  `x` for `×`, `->` for `→`, ` - ` for the ` · ` separator. No-color drops
  only SGR.
- Errors clear on the next non-synthetic user message; `✕` feed rows stay as
  history.
- **One home per fact exception:** the core restates the context level with the
  status line's value, thresholds, and color as an instrument reading. The
  model name never appears in the core; it appears only in `◆` rows as
  `◆ Model · old → new` (provider omitted). When narrow, the new ID keeps its
  width and the old ID shortens into the rest; with fewer than 6 cells left for
  it, only `→ new` remains (IDs from one vendor share a long prefix, so shrinking
  both would make them look alike); `◆ Model` never shrinks.

### Labels and text

- Station labels are fixed English proper names (`You`, `Files`, `Shell`,
  `Network`, `Browser`, `Memory`, `Agents`, `Skills`, `Hooks`, core `Model`),
  ASCII, at most 7 cells, identical in every locale and mode, like tool names.
  Natural translations do not fit the 7-cell column.
- Translated: title, idle text, narrow-terminal and off notices, setting text,
  and the `/activity` description; the palette label stays English like every
  palette action label. All pane strings pass `sanitizeText` and `replaceTabs`, are measured
  with `visibleWidth`, and are truncated, never wrapped, so no CJK phrase can
  break mid-phrase.
- Truncation keeps glyphs, labels and `+N`; the name shrinks first (24 cells
  max) and drops with its ` · ` when no cell remains.
- **Ambiguous width:** `×`, `●`, `○`, `◆`, `█`, `░`, `→`, `·`, and box-drawing
  characters are East Asian Ambiguous; the pane assumes 1 cell, like the rest
  of the TUI. Terminals rendering them at 2 cells should use the `ascii`
  preset.

### Responsive behavior and hysteresis

| Terminal | Result |
| --- | --- |
| under 65 columns (pane under 30 cells) | pane hidden, transcript full width; toggling shows the narrow notice once |
| pane under 36 cells, or under 30 rows | rows mode |
| pane 36 cells or more and 30 rows or more | map-capable |

In map-capable mode the 7-row map block is atomic: it shows once the row
budget reaches 12 (title, map, now, 3 feed rows) and hides when the budget
drops under 9; between 9 and 11 it keeps its previous state. At 120x36 the
map hides once the rows below the split reach 27. Hidden map draws rows mode.

### Row budget invariants

The host enforces these on the activity pane; the pane is not trusted:

- **I1 viewport bound:** pane rows <= max(0, terminal rows - rows below the
  split - 1).
- **I2 row-count neutral:** pane rows <= transcript rows, so the pane never
  changes the frame height.
- **I3 same frame:** rows below the split come from this frame's sibling
  renders (`TUI.measureFrameRowsAfter`); unknown means a budget of 0.

Consequences: every row the pane changes stays inside the live viewport, so
the pane causes no full redraws. In an empty session the pane is 0 rows and
grows with the conversation; a 0-row budget keeps the split width (restoring
it would rewrap the whole transcript) and shows no notice. The welcome
reservation measures the transcript at the split's transcript width. The
IRC pane stays unbounded.

### Motion and manual history

No motion. The pane, ledger, and classifier own no timers, animation
callbacks, or render requests; the wiring layer requests at most one render
per ledger change, coalesced with the event's own frame. Pane updates never
count as visible transcript output, so `New output — type to follow` never
lights for them. In manual history the pane stays in transcript coordinates,
usually below the visible window.

### Showcase matrix

`test/fixtures/tui/activity-map-showcase.ts` owns the literal keys
`<state>/<cols>x<rows>/<symbols>-<color>/<locale>` and
`scripts/capture-activity-map-showcase.ts` writes `terminal.txt`,
`terminal-ansi.txt`, `terminal.html`, and `metadata.json` per key under
`.skc/qa/` (not committed). 39 keys: 27 unicode-color `en` keys across
`empty-idle`, `working-mixed`, `concurrent-x3`, `error-marked`,
`error-cleared`, `model-change`, `context-warning`, `context-error`,
`feed-folded`, `feed-running-pinned`, `budget-tight`, `fresh-session`,
`irc-exclusive`, `narrow-yield`, `manual-history`, `sixel-hidden`; 9 locale
keys (`working-mixed` ko/ja/zh at 80x24 and 120x36, `empty-idle` ko/ja/zh at
120x36); 3 ascii no-color keys (`working-mixed` 80x24 and 120x36,
`error-marked` 120x36). A reviewer who did not implement the pane signs off
the evidence against this section.
