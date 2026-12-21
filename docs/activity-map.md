# Activity map

The activity map is a read-only side pane beside the transcript that answers "where is the agent working right now". It is a static station map: each kind of agent activity (file tools, shell, network, subagents, ...) is a station around a central **Model** core, and a short feed below lists recent calls.

The station-map idea is credited to [`alexeyw/lot-map`](https://github.com/alexeyw/lot-map) (MIT). It is used as a reference only; no code, assets, copy, or palettes were taken from it.

## Enable it

Controlled by `activityMap.mode` in `/settings` under **Tools → Activity Map**, or in `~/.skc/agent/config.yml`:

```yaml
activityMap:
  mode: on # off | on | open
```

| Mode | Behavior |
| --- | --- |
| `off` | No activity is collected and the pane cannot be opened; the toggle (`alt+m`, the palette entry, or `/activity`) only shows a status notice saying the map is off. |
| `on` (default) | Activity is collected; the pane is available but closed at start. |
| `open` | Same as `on`, and the pane opens at start. |

## Toggle it

- `alt+m` (`app.activityMap.toggle`; remap it in `keybindings.json`, see [keybindings](keybindings.md))
- Command palette (`ctrl+p`): **Toggle activity map**
- Slash command: `/activity`

The activity map and the IRC sidebar (`alt+i`) share the same right-hand split, so only one is shown at a time. Opening one replaces the other. When the session changes (see [Privacy](#privacy)), the IRC sidebar closes but the activity map stays open on an empty map.

## Sizes

The pane takes 30% of the terminal width (at least 30 columns, and never more than half the terminal). Layout depends on the terminal size:

| Terminal | Result |
| --- | --- |
| under 65 columns | Pane hidden, transcript uses the full width. Toggling shows a "needs a wider terminal" status message. |
| 65-119 columns, or under 30 rows | **Rows** layout: title, station strip (used stations, failing first, then running, then by session total; at most two rows; a trailing `+N` counts stations that did not fit), now row, feed. |
| 120 columns and 30 rows or more | **Map** layout: title, the 36 x 7 station map, now row, feed. |

The pane is never taller than the conversation beside it and never pushes rows past the viewport. In an empty session it has **0 rows**; it grows with the conversation (first the now row, then the title, then the feed, then the map or station strip). In map layout the 7-row map block appears once 12 rows are available and hides below 9 rows, so small changes below the transcript do not make it flicker. Maximum height is 25 rows (map) or 20 rows (rows layout). The pane sits beside the newest transcript rows, so while you scroll back through history it is usually out of view.

## Stations

```
              You ○ 3
              ┌───┴──┐
Files   ● 41━━┥Model ├──2  ○ Memory
Shell   ● ×2──┤ 42%  ┝━━7  ○ Agents
Network ✕ !1──┤███░░░├──3  ○ Skills
Browser ·   ──┤  ●   ├──   · Hooks
              └──────┘
```

The core shows `Model`, the context usage percentage (`?` with an empty bar while usage is unknown), a 6-cell context bar (same value, thresholds, and colors as the status line), and `●` while a model request streams or auto-compaction runs. Station labels are fixed English names in every locale, like tool names.

| Station | Lit by | Feed name |
| --- | --- | --- |
| **You** | user messages (not synthetic ones), `ask`, `todo_write`, `mission`, `resolve`, `report_finding` | `message` or the tool name |
| **Model** (core) | assistant requests, auto-compaction, auto-retry, model changes | `compaction`, `retry`, `old → new` |
| **Files** | `read` of local paths and `artifact://` / `local://` / `rule://` / `skc://`, `edit`, `write`, `find`, `search`, `ast_grep`, `ast_edit`, `locate`, `lsp`; bash commands that only touch files | tool or command name |
| **Shell** | other bash commands, `eval`, `debug`, `bisect`, `reverse_engineer`, `calc`, `render_mermaid`, `recipe`, `job`, `monitor`, `cron` | tool or command name |
| **Network** | `web_search`, `ssh`, `github`, `gitlab`, `telegram_send`, `generate_image`, every `mcp__*` tool, `read` of http(s) URLs; bash commands that use the network | tool name, `server/tool` for MCP, command name for bash |
| **Browser** | `browser`, `computer` | tool name |
| **Memory** | `checkpoint`, `rewind`, `read` / `write` / `edit` / `search` on `memory://` | tool name |
| **Agents** | `task`, `subagent`, `irc`, `yield`, `read` of `agent://`; the concurrency count is the larger of running Agents calls and active subagents | tool name |
| **Skills** | `skill`, `search_tool_bm25`, `skill_discovery`, `read` of `skill://` | tool name |
| **Hooks** | hook messages, stream rule triggers, and any non-MCP tool not listed above | custom type, rule name, or tool name |

A bash command is classified by its command names: any network command makes it Network, a command made only of file commands is Files, everything else is Shell. Commands held in variables and PowerShell land in Shell.

Antigravity (ACP) tool activity is mapped onto the same stations: Code Mode tool search is Skills, sandbox execution is Shell, and internal URL reads go to the station of their scheme. `SKC:<tool>` calls are classified by tool name only, because the title carries no path: `SKC:read` of a `memory://` path counts as Files, not Memory. `SKC:bash` is classified from the start of its command. Antigravity reports only finished calls, so those never show as running.

### Limitations

- Subskill plugin tools and extension tools land in **Hooks**; the session exposes no way to tell them apart from other custom tools.
- Hook handler runs (`tool_call` / `tool_result` handlers) are not observable. A call blocked by a hook shows only as a failure on the tool's own station.
- Recall memory backend activity is not observable; Memory reflects only `checkpoint`, `rewind`, and `memory://` targets.
- An Antigravity auto-review **deny** counts as a failure (feed name `denied`). Antigravity titles are truncated at 80 characters, so only the start of a bash command is classified.

## Legend

| Glyph | ASCII | Meaning |
| --- | --- | --- |
| `●` | `*` | running |
| `✕` | `x` | failed (cleared on the next user message; the feed row stays) |
| `○` | `o` | used this session |
| `·` | `.` | on the map: not used; in the feed: finished |
| `◆` | `#` | model change |

Counts next to a station: `!N` errors, `×N` (`xN` in ASCII) concurrent calls, otherwise the session total (`1k+` above 999); `!N` and `×N` cap at `9+`. On the map one count shows per station: `!N` wins, and `×N` starts at 2 because `●` already marks one running call. The station strip has no glyphs, so there every running station shows `×N`, even at 1, after `!N` when it also has errors (`Network !2 ×1`). While calls run, the title shows `×N`, the number of running tool calls on any station. Spokes turn heavy (`━━`, ASCII `==`) once a station has 5 or more calls. Status is never shown by color alone. The map tracks at most 256 running calls; with more running at once, totals catch up as those calls end.

With the ASCII symbol preset, the map also uses `|`, `+`, `-` for walls and corners, `#` / `.` for the context bar, `->` for arrows, and ` - ` instead of ` · ` between station and name. Use the ASCII preset if your terminal draws East Asian Ambiguous characters (`●`, `█`, box drawing) two cells wide; the map assumes one cell.

The now row shows the newest running tool call. With none running it shows `● Model · request` while a model request streams or `● Model · compaction` while auto-compaction runs, and the idle text otherwise. A manual `/compact` does not show here.

The feed shows at most 16 rows: finished rows first, then running ones. Consecutive finished calls on the same station fold into one row with `+N`; failures and model changes never fold. Elsewhere `+N` means something else: on the last running row it counts running calls not shown (any station), on the now row it counts the other calls running at the same time, and at the end of the station strip it counts stations that did not fit.

## Images

SIXEL and iTerm2 inline images advance the terminal cursor and cannot be clipped to the transcript column, so while any side pane (activity map or IRC sidebar) is visible they render as a text placeholder; a raw SIXEL sequence in tool output shows as `[SIXEL image hidden while a side pane is visible]`. Kitty images keep rendering. Closing the pane shows them again.

## Privacy

- The ledger keeps per-station counts, a short name per call (a tool, command, hook, or rule name of at most 32 characters of `A-Z a-z 0-9 _ . + : @ -`; an MCP tool keeps `server/tool`), the current model ID and the old and new model ID of each `◆` row (the part after the last `/` or `\`, same characters, at most 64; anything else shows as `model`), and, for de-duplication only, bounded lists of tool call IDs and hook signature hashes. Arguments, paths, URLs, and output are never stored; a path or URL is inspected only for its scheme and dropped.
- Bash command names are shown only for a fixed list of well-known commands (for example `curl`, `git`, `ls`, `bun`, `make`, `python`); any other command, such as a project script, is shown as `bash`. So the only words that can appear as a name are those listed command names, even when the scanner misreads a command. The name is also `bash` when the command uses a construct the scanner does not read exactly (a heredoc or here-string, ANSI-C quotes, line continuations, an array, arithmetic, `${…}`, process substitution, `case`, an extended glob or function definition, a `{ … }` group, a non-ASCII or control character, or very deep nesting). The station is classified either way.
- The ledger lives in memory only. It is never written to disk or sent anywhere, and it resets whenever the session changes: new session, session switch, resume, fork, branch, handoff (including auto-handoff), or a reload into another session.

## Performance

The pane registers no timers or animations. It redraws only when its activity ledger changes and the pane is actually visible, and its row budget is measured within the same frame, so opening it adds no full redraws to append-only output. Toggling it re-wraps the transcript once, the same as the IRC sidebar.
