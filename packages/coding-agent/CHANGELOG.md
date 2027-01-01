# Changelog

## [Unreleased]

## [0.9.27] - 2027-01-01

### Added

- `skc local-provider`: added `--provider <local|ollama|lm-studio|llama.cpp|omlx|vllm|sglang|custom|all>` to diagnose built-in and custom local servers, Ollama `/api/tags` discovery fallback, and a `30s` default streaming smoke timeout.
- `skc setup provider --preset`: added keyless auto-discovery local presets for `ollama`, `lm-studio`, `llama.cpp`, `omlx`, `vllm`, and `sglang` with optional `--base-url` (including private LAN HTTP) and `--model` overrides.
- `models.yml` schema: added `compat.parseInlineThinkTags`, `compat.numCtx`, `compat.keepAlive`, and `discovery.type: "vllm"`.

### Fixed

- `ModelRegistry`: marked implicit local `omlx`, `sglang`, and `vllm` providers as keyless so discovered local models appear in `getAvailable()` and `/model` presets (`macOS Local (oMLX)`) work without dummy API keys.
- `ModelRegistry`: improved Ollama (`/api/ps` + Modelfile `num_ctx`), LM Studio (`/api/v0/models` loaded context, VLM vision, embeddings filtering), `llama.cpp` (reasoning inference), and local/LAN discovery timeouts.

## [0.9.26] - 2026-12-31

### Changed

- `install.sh` / `install.ps1`: detect and warn when an older `skc` binary earlier in `PATH` (such as a legacy Bun or npm global install) shadows the newly installed GitHub Releases binary, print targeted uninstall commands, and prepend `%LOCALAPPDATA%\skc` to User `PATH` on Windows.
- Updated localized READMEs (`ko`, `zh`, `ja`, `es`, `fr`, `de`) and `packages/sayknow-cli/README.md` to document GitHub Releases installation and `skc update`.

## [0.9.25] - 2026-12-30

### Added

- Added `skc auth <list|status|login|logout> [provider]` so standalone binaries manage provider OAuth/API-key credentials directly without requiring Bun or `node_modules/@sayknow-cli/ai`.

### Changed

- Switched release distribution, `skc update`, interactive startup update checks, and default `install.sh` / `install.ps1` installs to standalone binaries on GitHub Releases (removing npm registry dependency from release publication and updates).

## [0.9.24] - 2026-12-30

### Added

- `computer`: post-action verification (`COMPUTER_VERIFY_FAILED`) for `ax_type`, `ax_focus`, checkbox `ax_press`, and live Drive `type` (using native `focusedElement` readback) to catch silent input drops, focus drift, unchanged checkboxes, and duplicated writes.
- `computer`: stuck-run early stopping (`COMPUTER_STUCK_RUN`) when an identical mutating action repeats 3 times without observed UI progress or 3 consecutive actions produce unchanged observations.
- `computer`: per-app operational notes (`<agentDir>/computer/app-notes.json`, `/computer note [list|set|delete]`, merged over curated macOS app defaults) appended to non-diff `inspect_elements` output for non-excluded apps.

### Changed

- `computer`: strengthened the deterministic safety gate to always confirm payment/login/signing/empty-trash/system-power targets, `Shift+Cmd+Delete` and power chords, and API-key/token/private-key text entry even when `computer.safetyConfirmations=false`; added context-aware checks for focused secure fields, plain `Delete` outside text fields, plain `Return` on focused action/launch buttons or risky dialogs, duplicate message sends within 60 s, and European Latin-script risky labels with localized back-out exceptions.
- `computer`: unified `getBrowserComputerAdapter` enablement rules with `ComputerTool` (enabled by default on Apple Silicon macOS unless disabled) and connected the active-window indicator overlay helper (`computer.indicator.enabled`) to runtime execution, `/computer display`, and headed browser sessions.

### Fixed

- `computer`: fixed `Ctrl+arrow` Space-switching chords bypassing the display-scope safety gate when `ctrl` normalized to `control`, expanded `keypress` support to full modifiers/letters/digits/symbols/function keys with proper chord flags and cleanup, implemented `title_contains` filtering and display-scope enforcement for `screenshot` (`target: "window"`), and chunked Unicode typing into 20 UTF-16 code units without splitting surrogate pairs.

## [0.9.23] - 2026-12-29

### Added

- ACP clients can mark a text block as their own note with `annotations.audience: ["assistant"]`. The model still reads it, but workflow, skill and language detection read only what the user wrote.
- Tool search says which macOS permission is missing when it offers `computer`, instead of leaving it to the first failed call. Tool approval waits are logged separately from the run.

### Fixed

- Keep the output of a stopped command in client terminals, and say that part of it may already have taken effect.
- Run `cd /tmp; ls && echo ok`, `cd "$HOME/x" && ls` and similar commands in the shell instead of failing with `Working directory does not exist`.
- Tell the agent not to repeat actions the user perceives, such as playing sound or sending a message, just to verify them.
- Settings saved under names used before 0.9.0 apply again, including `skills.enablePiUser` and `skills.enablePiProject`. Without them, skill search skipped your own and project skills.
- Web search keeps working on networks DuckDuckGo refuses, such as VPNs: SKC asks a configured SearXNG first, then reads DuckDuckGo in its built-in browser.
- Generate images through Antigravity again: its previous default image model was retired and answered 404. When the default is retired once more, SKC uses an image model Antigravity lists. Image sizes no longer fail with 400 on Gemini image models.

## [0.9.22] - 2026-12-28

### Changed

- Google chat now uses Antigravity ACP. Sign in with `/login antigravity-acp` and select a model with `/model`. Saved `google`, `google-antigravity`, `google-gemini-cli`, and `google-vertex` selections require manual reselection instead of switching providers automatically. Rename custom providers that use those IDs. Existing credentials and third-party routes such as `openrouter/google/...` remain available.
- Automatic task routing no longer picks another model for a role whose configured model is retired. A model assigned to a declared specialty still applies.
- A retired model is refused, not replaced, by `skc serve` sessions, local memory consolidation, AI commit messages and prompt classification. Within one ACP process, sessions stay blocked after a reconnect, a fork, or a selection the host did not apply.

### Fixed

- Keep the working folder when an ACP session fails to start, and reopen saved conversations that an earlier failure recorded with an `unknown` folder (`Broker returned conflicting session scope`).
- Hide ACP sessions that failed to start and have no saved conversation from the session list.
- Give every ACP session start 30.5 seconds to become ready. Sessions without MCP servers previously stopped after about 9 seconds.

## [0.9.21] - 2026-12-28

### Changed

- Gemini starts connecting when selected and overlaps tool discovery with preparing reusable system instructions. An expired cached sign-in may open a browser before the first question.
- Workspace switches and tool-less one-shot requests can use fresh sessions on the same authenticated Antigravity connection when the binary, `PATH`, and `SHELL` stay outside the target workspace.
- SKC reuses one verified private Antigravity CLI copy, checks ownership, permissions, size and signature on each connection, and disables the CLI's auto-update.

### Fixed

- Keep the beginning of streamed replies in scrollback when tool output collapses in narrow terminals.
- Correct the Antigravity login guide to distinguish the SKC model switch from a standalone `agy>` session.

- Distinguish SKC MCP permissions from shell commands in Antigravity planning. Ask once for ambiguous wrappers and distinguish SKC policy blocks from user declines.
- Keep Blueprint review files in the parent run and preserve verified plan hashes. Gemini can resume bundled reviewers for revisions without repeated `yield` prompts. Execution still requires approval.
- A final Blueprint selection hands off once to Voyage or Octo without `--force`. Expired or dismissed approvals never select the recommended action.
- Keep Voyage in goal planning until goals exist, then allow session-bound Voyage commands without Blueprint shell restrictions. Disconnecting an MCP request cancels its pending selector.
- Report failed background subagents as `failed` on initial runs and retries. Completion callbacks see the final status and session shutdown no longer hangs on queued results.
- Clean up unused Antigravity CLI copies under `~/.skc/agent/antigravity-cli`, including leftovers from older versions on the next Gemini connection.

## [0.9.20] - 2026-12-24

### Fixed

- Ship the Voyage and Antigravity recovery fixes with the local `/cancel` command and its session helper classified as TUI-only in the SDK inventory.
## [0.9.19] - 2026-12-24

### Fixed

- Keep Voyage goal setup out of Antigravity's separate plan mode while retaining SKC mutation checks. Report empty Antigravity turns and the first failed tool instead of silently finishing.
- Scope planning questions to the active session. Use `/cancel` to leave Sonar or Blueprint without losing chat or saved plans, or explicitly invoke `/skill:voyage` or `/skill:octo` to hand off a finalized Blueprint.
## [0.9.18] - 2026-12-24

### Fixed

- Fixed Antigravity ACP login overlooking CLI installations on PATH, in user directories, or under a custom Homebrew prefix on macOS.

- Bundled the Telegram gateway in the npm CLI. Automatic startup now uses the same gateway as `skc telegram start`, checks for an existing process and drops desktop broker scope.
- Telegram now confirms receipt before running commands to reduce duplicate execution after a crash. Discord saves its gateway session to resume after restarts when Discord permits it.
- `skc gc --sessions-older-than` protects sessions held by `skc serve` and stops pruning when a detected daemon cannot report open sessions. Managed sessions started in the home directory can now be pruned.
- `skc-bot` replaces shared settings atomically per file and cleans up stale temporary MCP directories at startup.
- Updated browser dependencies and the workspace HTML parser resolutions to address dependency advisories.
- Marked the removed RPC and Bridge modes as historical in the integration guides.
## [0.9.17] - 2026-12-23

### Breaking Changes

- Discord replies, button answers, and `/sdk` commands are accepted only from `notifications.discord.authorizedUserId`. Until you set it, Discord only sends notifications. Run `skc config set notifications.discord.authorizedUserId <your Discord user ID>`.

### Added

- Added `--discord-authorized-user-id` to `skc notify setup discord`.
- Added `skc gc --sessions-older-than <days>`, which lists saved sessions unused for that long and deletes them with `--prune`. Starred and open sessions are kept.
- Added `session.idleCloseHours`.

### Changed

- Long sessions stay responsive while the model writes: the context usage shown on screen no longer copies the whole history for every chunk.
- `skc sdk --help` starts about ten times faster and uses about 235 MB less memory.
- Background sessions, such as those started from an editor or Telegram, close after 24 hours without use instead of running until you stop them. The conversation stays saved and can be resumed, but its Telegram topic is removed. Set `session.idleCloseHours` to change this, or `0` to turn it off.
- SKC plugin bundles installed with `--project` must be installed again once.
- `skc lab` keeps its Python environment in `~/.skc/lab-python-env/` instead of the project's `.skc/python-env`. The first run in each project creates it again, and you can delete the old folder.
- A running Discord or Slack daemon applies a changed or removed authorized user within seconds.

### Fixed

- `skc -p` exits as soon as the answer is done. It used to wait about five seconds more.
- An SKC plugin bundle that comes with a cloned repository no longer runs its tools, hooks, or MCP servers. Only bundles you installed yourself run.
- An untrusted repository's `bunfig.toml` can no longer run code when `skc` starts there. On macOS and Linux an npm or Bun install protects its launcher on its first run, so run `skc --version` once from your home folder after installing. An install you cannot write to, such as one made with `sudo npm install -g`, stays unprotected, and `skc --version` says so. On Windows, use the standalone binary for repositories you do not trust.
- Project settings files can no longer set `auth.broker.url`, `auth.broker.token`, `providers.imageCustomUrl`, `providers.imageCustomKey`, `providers.imageCustomKeyEnv`, `searxng.endpoint`, any `telegram.*` setting, `skills.enableClaudeProject`, `skills.customDirectories`, `mcp.enableProjectConfig`, `computer.capture.excludeApps`, or `plugins.security.riskThreshold`. Set them in your user config.
- Project settings files can turn these safeguards on but no longer loosen them: `secrets.enabled`, `computer.enabled`, `computer.alwaysOn`, `computer.safetyConfirmations`, `providers.antigravityYolo`, and `plugins.security.scanMode`.
- `OLLAMA_BASE_URL`, `LLAMA_CPP_BASE_URL`, and `LM_STUDIO_BASE_URL` are no longer read from a project `.env`.
- The Telegram gateway that `skc` starts no longer takes its allowlist, API server, or other `SKC_TELEGRAM_REMOTE_*` values from a project `.env`.
- Installing a Python package for speech-to-text or another tool no longer takes the package server from a project `.env`.
- Detecting Taskfile tasks no longer runs a project's `status:` commands with Task 3.44 and older.
- Detecting Cargo tasks no longer runs the toolchain that a project's `rust-toolchain.toml` points at.
- Reading a web page that is slow to convert now stops at the fetch timeout or when you cancel.
- `reverse_engineer` no longer follows a project's `.npmrc` or runs a package from its `node_modules` when it starts through npx.
- YouTube transcripts no longer load a `yt-dlp.conf` from the project folder.
- Speech-to-text runs Python outside the project folder, so project files cannot replace whisper, numpy, or pip.
- Session endpoint files that point to another machine are rejected.
- Telegram pairing needs a one-time code, shown as a link, instead of accepting the first private message.
- Delve debugging on macOS uses a private Unix socket (needs Delve 1.22.1 or newer), and debug adapter requests are refused until initialization completes.
- With `secrets.enabled`, secrets are also hidden in tool-call arguments, `/aside`, prompt routing, prompt suggestions, memory requests, and commit requests.
- Discord no longer reconnects several times a second when the connection is refused or keeps dropping.
- Idle Slack connections are no longer dropped every minute.
- Discord, Slack, and Telegram connections no longer hang for minutes when the service does not answer.
- An undeliverable Discord or Slack command is no longer retried many times a second.
- One broken session no longer keeps the Discord or Slack daemon from serving the others.
- Updated fflate to 0.8.3 and zod to 4.6.6 for security fixes.

## [0.9.16] - 2026-12-23

### Fixed

- Expanded macOS Antigravity CLI auto-discovery in `acp-runtime.ts` beyond the two hardcoded `/opt/homebrew/Caskroom` and `/usr/local/Caskroom` paths to also check `HOMEBREW_PREFIX`, `PATH` (`agy` / `antigravity`), common user bin directories, and Homebrew/shell `exec` wrapper scripts before Apple `codesign` verification.
- A command that times out after printing something now says so when it ran in an ACP client's terminal or in the interactive PTY. The model used to get only the partial output, as if the command itself had failed.

## [0.9.15] - 2026-12-23

### Fixed

- Release ACP terminal handles automatically on adapter close/reconnect or undeliverable `terminal.create` responses, sanitize `terminal.output` before JSON serialization, and preserve `sentWhole` across duplicate `message_end` events.
- Retire abandoned SDK broker scopes atomically via `rename` before `rm`, and reject pending Reverse RPC requests immediately when a response exceeds the payload size limit instead of leaving callers waiting.
- Added `<completion-contract>` rules to treat error messages as symptoms (verifying blamed files/paths and code before diagnosing) and to distinguish message/symptom changes from root-cause fixes when reporting status.

## [0.9.14] - 2026-12-22

### Added

- Added optional `compaction.model` and `compaction.reasoning` (default `"low"`) settings to route compaction summaries to a dedicated model or adjust their reasoning effort.
- Added `SKC_BROKER_SCOPE` and `SKC_BROKER_OWNER_PID` for desktop apps that embed skc. The app gets its own broker, so macOS attributes permission prompts and grants to the app instead of the terminal that first started skc. Saved sessions and the session index stay shared, and the broker ends with the app.

### Changed

- Compaction now defaults to `compaction.strategy: "context-mode"`, which calls no model: the conversation stays as written and tool output moves to searchable session artifacts. Set `"context-full"` to keep written summaries. `/compact <focus>` still writes one.
- `search` shows at most one line after each match when every path is a session artifact, so looking up archived context costs fewer tokens.
- Compaction summaries now use the model assigned to the `executor` role, and the active session model when that role is unset, unavailable, or fails. Set `compaction.model` to choose another model. Antigravity summaries run on a separate connection with every tool permission refused.
- Invoking a non-workflow skill whose instructions are already in the live context now sends a short reference instead of the full body again; the full body is sent again once compaction has removed it.
- `security-review` now loads its core workflow first and its five appendices on demand, like the bundled UI skills.

### Fixed

- Fixed ACP clients never receiving permission prompts, file requests or terminal commands from a session host: the calls reached the client connection detached and threw before anything was sent.
- On macOS the `bash` tool description now covers the AppleScript mistakes agents kept making with `osascript`: reserved words used as variable names, operators from other languages, app terms outside a `tell` block, and reading properties when nothing matched.
- Stopped the Antigravity ACP idle watchdog from ending a turn as "stalled after 180s" while Antigravity was waiting on its own background command or timer. Silence during an open native tool call is now tolerated for up to 10 idle windows (30 minutes by default); silence without one still fails after one.

## [0.9.12] - 2026-12-21

### Changed

- System prompt, `executor`, `planner`, `critic`, and Blueprint now forbid building a parallel screen or module for integration work: wiring a backend or real data changes the data path behind the existing surface. Blueprint plans must name preserved surfaces and include one end-to-end acceptance criterion on that surface, and per-component passes no longer count as an outcome claim.
- Decoupled UI `hideThinkingBlock` from wire-level `hideThinkingSummary` on session creation so hiding thinking in the UI no longer emits `display: "omitted"` or exposes long thinking turns to idle-timeout aborts.
- Updated `title-generator` and `prompt-suggestion` to resolve `["smol", "default"]` instead of always invoking the primary `default` model.
- Deduplicated `singleActionSchemas` inside `computer`'s nested `batch`/`branch` definitions so the wire JSON schema stays compact while preserving full runtime validation.

### Fixed

- Stopped `todo_reminder` from spamming reminders 2/3 and 3/3 after a no-tool stop or re-triggering on unchanged incomplete todo lists across turns.
- Stopped `volatile-project-context` from oscillating between tree-bearing and tree-less copies every `< 30s` turn and leaking duplicates into live history.
- Re-enabled `yield` in the Antigravity Code Mode MCP bridge (including planning mode), stripped remaining tool-dependent system-prompt sections (`<images>`, `<exploration>`, and the `lsp references` bullet) to avoid unnecessary ACP session reopens, rejected credential-shaped model IDs (`u:p@host`, `https://u:p@host`) in `toModelName`, and honored explicit `--session-id` in `skc voyage`.
- Switched Codex WebSocket sessions to SSE on transport failure during `handleCodexStreamFailure` and cleared stale buffered WebSocket frames before starting a reused-socket request.
- Skipped the duplicate outer lazy-stream idle watchdog on `anthropic-messages` (so inner `ANTHROPIC_SILENT_THINKING_IDLE_WINDOWS` stays intact), avoided attaching `fast-mode-2026-02-01` after `fastModeDisabled`, and restricted `mustPreserveLatestAnthropicThinking` to matching providers (preserving same-provider Anthropic model switches while dropping cross-provider thinking blocks).
- Handled `response.incomplete` in `openai-responses-shared`, retained text `thoughtSignature` in `streamGoogle`, recognized `gemini-4-*` for skip-thought-signature replay, tracked interleaved OpenAI-compat streaming `tool_calls` by `index`, fixed the `requiresThinkingAsText` string-`.unshift()` crash, and prevented `compat.extraBody` from overwriting explicit `disableReasoning`.
- Classified Bedrock Claude Sonnet 4.6+ as `anthropic-adaptive`, emitted `output_config.effort` for `anthropic-budget-effort`, omitted sampling params when thinking/restrictions apply, mapped streamed Bedrock exception types to HTTP status codes, and preserved non-success `messageStop` reasons.
- Preserved Gemini/Cloud Code Assist `finishReason` and `promptFeedback.blockReason` error messages, cleared `errorKind` on retry resets, defaulted empty `functionCall.args` to `{}`, and surfaced bounded sanitized `stderr` tails on Antigravity ACP errors.
- Added idle/first-event/abort timeouts, `fallbackManaged` retry gating, error-body diagnostics, and indexed `tool_calls` accumulation to `ollama`; added HTTP/2 error handling, abort-listener cleanup, and JSON-first argument parsing (avoiding `"None"`/`"True"`/`"False"` string corruption) to `cursor`; preserved `content_filter` details in Codex `handleResponseCompleted`.

## [0.9.10] - 2026-12-21

### Added

- Antigravity tool activity rows in the TUI now carry a bounded output preview (command output, diff summary, or error), shown under grouped rows and on expanding a single row.
- Activity map side pane: a static station map of where the agent is working (files, shell, network, browser, memory, agents, skills, hooks around a Model core with context usage) plus a short activity feed. Controlled by the `activityMap.mode` setting (`off` | `on` | `open`, default `on`: available but closed at start), toggled with `alt+m` (`app.activityMap.toggle`), the command palette, or `/activity`. It has no timers or animations and shares the right-hand split with the IRC sidebar, so only one of them is open at a time. See `docs/activity-map.md`.
- `computer`: `inspect_elements` rows carry stable `ref` ids (`r1_…`) usable by `ax_press`/`ax_focus`/`ax_type` and `click`; coordinate `click`/`double_click`/`drag` accept `expect` (`{ref}` or `{role?, name?}`) and fail with `COMPUTER_TARGET_MISMATCH` when the live hit-test differs; `inspect_elements` accepts `diff_from` for a value-free snapshot diff.
- `computer`: `wait_for` waits on element, value, window, app-running, `ax_changed`, `screen_stable`/`screen_changed` (backed by opt-in in-memory `live_start`/`live_frame`/`live_stop` streams), and `all`/`any` conditions (`COMPUTER_WAIT_TIMEOUT` at the action deadline).
- `computer`: macOS 14+ `ScreenCaptureKit` filtered capture (`display`, `window`, and `region` targets with native app/indicator exclusion and LRU `capture_id` frame registry), opt-in `CGVirtualDisplay` isolation (`isolate_start`/`isolate_stop`/`isolate_status` with write-ahead AX restoration journal), single-monitor scope restriction (`list_displays`, `set_display_scope`, `COMPUTER_OUT_OF_SCOPE`, `COMPUTER_DISPLAY_SCOPE_LOST`), and click-through active-window indicator overlays (`computer.indicator.enabled`).
- `computer`: cross-process app/window/drive leases with `claim`/`release` (`COMPUTER_APP_BUSY`, `COMPUTER_DRIVE_BUSY`), and a `parallel` action that runs 1..4 per-app lanes of `ref`-based AX steps, concurrently across apps and in turn within one app.
- `computer`: `batch` steps accept a one-shot `expect_condition` alongside pointer target `expect`. A false precondition or `wait_for` timeout can use `on_mismatch: "decide"` with up to 4 planner-written branches. With `computer.decider.enabled` (default off), a session model picks one branch from role/name-only element lines (at most 8 decisions per batch); chosen actions keep the normal gate, approvals, leases, and mode ceiling, otherwise the batch fails with `COMPUTER_NEEDS_PLANNER`.
- `computer`: `/computer record start|stop|list|delete` records `skc-computer-trace/1` traces (no screenshots; typed text parameterized unless `--include-text`), and `skc computer replay <trace>` replays them without an LLM (`--dry-run`, `--param-file`, `--allow-app`, `--report json`; exit 0 success, 1 UI mismatch, 2 invalid or not approved).
- `computer`: new settings `computer.capture.excludeApps` (defaults to Keychain Access, Passwords, and common password managers), `computer.clickVerification` (`when_provided` | `required`), and `computer.decider.enabled`.

### Changed

- The SIXEL fallback now reads `[SIXEL image hidden while a side pane is visible]` and applies while any side pane (IRC sidebar or activity map) is visible; iTerm2 inline images likewise show a placeholder while the activity map is visible, as they already did with the IRC sidebar.
- The IRC sidebar split host was generalized into a shared side-pane host used by both the IRC sidebar and the activity map.
- `computer` now commits every AX action and Drive input through a native guard (lease, verification token, exclusion list) after resolving the target live; the safety gate's risky-target rules also cover hit-tested `click`, `double_click`, and each `drag` endpoint. A hit-test that gets no answer within 500 ms (one internal retry) fails with `COMPUTER_TARGET_UNVERIFIABLE` without input, and clicks are never retried.
- `computer.capture.excludeApps` covers bundle IDs and their dot-separated helpers across inspection, element actions, leases, waits, pointer targets, recording, replay, and macOS 14+ `ScreenCaptureKit` captures/streams. On macOS <14, filtered or targeted capture fails with `COMPUTER_CAPTURE_UNSUPPORTED_OS`.
- The `computer` tool prompt and `docs/tools/computer.md` describe the current schema, limits, leases, decider restrictions, and capture refusal.

### Fixed

- Antigravity ACP now forwards turn instructions and live tool changes, applies SKC planning restrictions before automatic approvals, and stays out of structured decision calls.
- Antigravity ACP no longer launches with `--dangerously-skip-permissions` under YOLO; every native permission passes through SKC so a skill that starts planning mid-turn still blocks writes.
- During planning, Antigravity native shell requests use the read-only allowlist (checking `rawInput.command` as well as the title), and native edits in `sonar`/`blueprint`/`voyage` are approved only when every target is an absolute path the SKC workflow mutation guard accepts.
- Planning-time SKC `bash` calls through the Antigravity Code Mode bridge are bound to the current session and workspace, so `skc` commands naming another `--session-id` or `--worktree-root` are rejected.
- The Antigravity system prompt append drops SKC native-tool sections (`<inventory>`, `<tool-priority>`, `<lsp>`, `<ast-tools>`), so activating a tool mid-conversation no longer reopens the ACP session.
- While a side pane is visible, the welcome card measures the transcript at the split's left width, so wrapped transcript rows no longer push the frame past the viewport.
- `skc voyage create-goals` now reads `--scope-paths-json`, `--scope-surfaces-json`, and `--integration-base-ref`, and `skc voyage expand-scope` now reads `--paths-json` and `--surfaces-json`; the CLI previously dropped these values, so shorthand scoping failed with `verification_scope_required` and `expand-scope` always reported missing flags.
- Fixed Antigravity image generation calling the retired `daily-cloudcode-pa.sandbox.googleapis.com` host (HTTP 403); it now uses `daily-cloudcode-pa.googleapis.com`

## [0.9.9] - 2026-12-19

### Added

- Shared QuickJS WASM Code Mode MCP core (`src/code-mode-mcp`) with fixed 2-tool surface (`search` + `execute`), `capabilities.tools.listChanged = false`, deeply frozen catalog, recursive prototype-pollution scrubbing, per-execute tool call cap, multimodal image pass-through, and anti-swallow instruction preservation.
- Shared multi-session daemon (`skc serve` + `src/session-daemon`) hosting N concurrent `AgentSession` instances inside one resident process over a local Unix Domain Socket (`~/.skc/agent/run/session-daemon.sock`).
- Thin native Rust CLI frontend crate (`crates/skc-cli`, binary `skc-fast`, ~685 KB) for sub-10ms fast paths, ~4.4 ms interactive time-to-first-input, ~2 MB client RSS, and direct Unix-socket streaming to `skc serve`.
- Bundled `stylegallery` UI skill (`changeroa/StyleGallery`, MIT / CC BY 4.0) for layout patterns, spatial recipes, responsive shells, design terminology, and art direction, plus hybrid progressive disclosure (`src/defaults/ui-skill-hybrid.ts`): bundled UI skills now load mandatory core rules with a compact appendix index, support single-turn batch loading via `skill({ names: [...] })`, and resolve individual appendices and cross-skill search on demand via `skill({ name, section })`, `skill://<name>/<appendix>`, and `skill://ui-skills/search?q=<query>`.

### Changed

- Migrated all internal MCP servers (`sdk`, `coordinator`/`hermes`, `antigravity`) and default external MCP tool bridging (`mcp.codeMode: true`, exposing `mcp_search` + `mcp_execute`) to QuickJS-backed Code Mode MCP.
- Lazy-loaded heavy startup imports across `packages/coding-agent/src/cli.ts`, `main.ts`, `web/search`, `packages/utils/src/mermaid-ascii.ts` (`beautiful-mermaid`), and `packages/ai/src/providers/*` (`@anthropic-ai/sdk`, `openai`), cutting `--version`/`--help` latency by ~6–7× and CLI entry RSS by 4×.
- Changed the default `defaultThinkingLevel` setting from `high` to `medium` across providers when no explicit level or model-specific `defaultLevel` is set.

### Fixed

- `/model` now asks for a reasoning level for every reasoning model with selectable efforts, not only `openai` / `openai-codex`. Anthropic, Google, xAI, and other reasoning models assigned to `DEFAULT` or picked as a temporary model previously skipped the menu and either silently reused the previous `DEFAULT` level or cleared reasoning.
- `/model` specialty assignments (e.g. Executor → Implementation) now go through the same reasoning menu instead of copying the parent role's level, and Esc returns to the specialty row.
- Models without an effort choice (non-reasoning, or reasoning without thinking metadata) are assigned without a stale `:<level>` suffix, and a single-option "off" menu is no longer shown for them.
- `AgentSession.setModel()` / `setModelTemporary()` treat `inherit` as "no explicit level" (falling back to the model's `defaultLevel`, then the current level) instead of clearing the session's reasoning level, and no longer record `:inherit` in configured model chains.
- The `/model` reasoning menu now opens on the level the target already runs at (its pinned role or specialty level, the live session level for an unpinned `DEFAULT` or a temporary pick, else `defaultThinkingLevel` / the model's `defaultLevel`), clamped to the new model. It previously always opened on `off`, so pressing Enter turned reasoning off.
- `/model [target] <model>` and `AgentSession.setModel()` fit a level carried over from the previous model onto the new one: a non-reasoning model drops it and an unsupported effort clamps to the nearest supported one, instead of persisting e.g. `:xhigh` on a model that tops out at `high`.
- Temporary `/model` picks keep the chosen level in the `Temporary model:` status message and in the runtime `DEFAULT` fallback entry; both previously dropped the `:<level>` suffix.
- `/model` and `/effort` reasoning menus now display the model's `provider/id` and thinking control mode (`[adaptive effort]`, `[thinkingLevel]`, `[token budget]`, `[budget + effort]`, `[reasoning effort]`, `[on/off toggle]`), tailor level descriptions to the model and provider instead of hardcoded Opus/token strings, and omit `off` (and clamp carried `:off`) for always-on reasoning models that cannot disable thinking (`o1`/`o3`/`o4-mini`, Gemini 2.5+/3.x Pro, DeepSeek R1/reasoner, or `supportsOff: false`).
- The `skc mcp-serve sdk` end-to-end test bounds every wait and SIGKILLs a hung child, so a stuck CI run fails with the child's stdout/stderr instead of a bare 60s timeout, and the test no longer idles 15s on an uncancelled timer.
- Compaction, auto-compaction, handoff, and branch summaries now detect the user's most frequently used conversation language (falling back to the active UI locale) and pass it to the summarizer, and `[compaction]` / `[branch]` summary chrome now localizes via i18n instead of hardcoded English labels.

## [0.9.8] - 2026-12-17

### Added

- **macOS `computer` tool Freefall-inspired extensions** (`packages/coding-agent/src/tools/computer.ts`, `packages/coding-agent/src/tools/computer/safety-gate.ts`):
  - Added background Accessibility control (`inspect_elements`, `ax_press`, `ax_type`, `ax_focus`) so native macOS apps can be inspected and controlled without moving the cursor or stealing focus, while excluding and blocking `AXSecureTextField` password fields (`COMPUTER_SECURE_FIELD_BLOCKED`).
  - Added safe `open` action for installed macOS `.app` bundles, plain folders, and `http`/`https`/`mailto` links (background by default in `auto`/`background` mode, foreground in `drive`, preview-only in `dry_run`).
  - Added `computer.mode` (`auto`, `background`, `drive`, `dry_run`) with a non-escalating ceiling, `computer.safetyConfirmations` deterministic safety gate (hard-denying obfuscated dangerous shell commands and refused URI schemes; confirming quit/close/delete/send chords, multiline typing, and risky AX buttons/dialogs while allowing safe back-out buttons), and `computer.pointerTolerance` (`standard`, `sensitive`, `assistive`, `off`) for Drive-mode human takeover detection (`COMPUTER_USER_TAKEOVER`).
  - Added local TUI-only `/computer [status|resume]` slash command (excluded from model tool schemas and remote ACP) so users can inspect supervisor status and clear double-`Esc` / kill-switch suspension without restarting SKC.
- **Antigravity ACP TUI tool grouping** (`packages/coding-agent/src/modes/components/antigravity-tool-group.ts`, `packages/coding-agent/src/antigravity/acp-runtime.ts`): grouped consecutive Antigravity ACP internal tool activities into a collapsible summary line (`ctrl+o` to expand) and normalized staged relative traversal paths into compact workspace-relative or `~`-shortened single-line titles.

### Fixed

- Scoped `computer` Drive-mode `clearUserTakeover()` to genuine new user turns in `AgentSession` (`message_start` for user-attributed prompts/steers/follow-ups only) so same-turn follow-up tool calls and synthetic continuations cannot clear an active `COMPUTER_USER_TAKEOVER` latch.

## [0.9.6] - 2026-12-16

### Changed

- **Antigravity Code Mode MCP (`search` + `execute`)**: replaced the multi-tool Antigravity ACP HTTP MCP bridge (`packages/coding-agent/src/antigravity/mcp-bridge.ts`) with a pure Cloudflare-style Code Mode MCP server backed by an isolated QuickJS WASM sandbox (`packages/coding-agent/src/antigravity/code-mode-sandbox.ts`). `tools/list` now exposes only two fixed compact tools (`search` and `execute`) regardless of how many SKC, extension, or external MCP tools are active; `search` inspects the live tool catalog on demand, and `execute` runs sandboxed JS/TS with `skc.tools.<name>(args)`, `skc.call(name, args)`, `skc.readInternalUrl(url)`, and `skc.listTools()` for multi-step chaining, local filtering, image passthrough, inline `skill` instruction capture, and mid-script dynamic tool discovery without reopening the ACP session.

### Added

- Added interactive automatic continuation (`InterruptedStepContinueController`, configured via `retry.autoContinueInterrupted` default `true` and `retry.autoContinueMaxAttempts` default `3`) so interrupted steps that cannot safely auto-resume in place (e.g., mid-thinking or non-replayable provider streams) automatically send a bounded, Esc-cancellable continuation turn instead of pausing on `"The interrupted step was not resumed automatically. Send a message to continue."`.

### Fixed

- Fixed Antigravity ACP multi-step context reporting and false-positive overflow recovery (`◫ 375.7%` / `Context overflow recovery skipped: nothing eligible to compact`): `AntigravityAcpRuntime` now prefers the authoritative live `usage_update.used` context fullness over `PromptResponse.usage`'s cumulative multi-sub-turn billing sum, deduplicates repeated `completed`/`failed` `tool_call_update` notifications per `toolCallId`, and collapses multiline tool titles onto a single line so `✔` completion badges stay visible.

## [0.9.5] - 2026-12-15

### Fixed

- Added non-destructive chunk iteration (`[Symbol.iterator]`) to `BoundedChunkAccumulator` so `OutputSink` artifact write failures preserve the pending raw replay queue and retry cleanly without overwriting or dropping prior bytes (`sayknow-v0.9.4` failed CI before publish; re-releasing all `0.9.4` optimizations and the QuickJS WASM sandbox as `0.9.5`).

## [0.9.4] - 2026-12-15

### Changed

- **QuickJS (WASM) JavaScript `eval` sandbox**: replaced the Bun `vm` JavaScript eval runtime with a QuickJS WebAssembly sandbox (`quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-sync`) running inside a dedicated worker thread with 256 MiB heap, 256 KiB guest stack (safe on macOS 512 KiB worker threads), interrupt-driven wall-clock deadlines (including queue-wait cancellation/timeout in `runQueued`), and JSON-only host tool bridging (`tool.<name>(args)`). Host globals (`Bun`, `process`, `require`, `fetch`, `Buffer`, `fs`, `import`) are no longer exposed directly inside JS cells. (gajae #7801)
- Amortized tail trimming (`TailChunkQueue`) and bounded pending file-write references (`BoundedChunkAccumulator`) in `streaming-output.ts`, eliminating quadratic buffer shifts and redundant summary recomputation on large tool outputs. (gajae #8240)

## [0.9.3] - 2026-12-15

### Added

- Added interactive TUI `/night` slash command (`status`, `pin <task>`, `ideas`, `report`) and automatic morning Telegram briefing delivery when a `skc night run` finishes with Telegram notifications configured.
- Exported `@sayknow-cli/natives/loader-state` from `packages/natives/package.json` so `@sayknow-cli/coding-agent` no longer relies on a monorepo-only relative path (`../../natives/native/loader-state.js`) that breaks nested npm/Bun global installations.

### Fixed

- Added an activity-aware stream idle watchdog (pausing during user permission prompts and active SKC MCP bridge tool calls) to `AntigravityAcpRuntime` so stalled ACP turns cleanly recover instead of spinning `Working…` indefinitely until aborted.
- Classified Antigravity ACP `429` quota/rate-limit, `503` overload, and stream-timeout errors with structured `errorStatus` so SKC auto-retry and auto-fallback handoff work seamlessly.
- Captured ACP `usage_update.used` token counts into turn `usage.input` so TUI context `%` and auto-compaction reflect real Antigravity context fullness, and checked live registered models when fetching Antigravity `/usage` and `skc night` quotas.
- Fixed `subagent` `action: "steer"` on live `running` subagents without a `sessionFile` so steering uses the live handle instead of throwing `has no session file`.
- Filtered non-chat/non-tool models (`image`, `tts`, `audio`, `realtime`, `embed`, etc.) out of `decisions/llm-backend` candidate ranking to stop multi-second 400/429 stalls and `http-400-requests` log buildup.
- Updated `NightBudgetTracker` to honor configured `modelRoles` defaults and rank newest flagship coding models first instead of picking older or mini/image variants.
- Cleared remaining Biome optional-chain warnings in `voyage-terminal-proof.ts`.

## [0.9.2] - 2026-12-14

### Fixed

- Guarded `modelRegistry.authStorage` and `modelRegistry.registerProvider` in `runSubprocess` before hydrating `antigravity-acp`, updated the CLI command-surface test for `skc night`, and classified `agent_session:syncCapturedSkillPromptState` as an internal exclusion in the SDK operation inventory (`sayknow-v0.9.1` failed CI before publish; re-releasing all `0.9.1` features as `0.9.2`).

## [0.9.1] - 2026-12-14

### Added

- In-process authenticated Streamable HTTP MCP bridge (`packages/coding-agent/src/antigravity/mcp-bridge.ts`) for `antigravity-acp` sessions: automatically exposes live SKC tools (`skill`, `skill_discovery`, `ask`, `task`, `subagent`, `todo_write`, `monitor`, `job`, `ast_grep`, `ast_edit`, `lsp`, extensions, and connected user MCP tools), `read_internal_url` (`skill://`, `rule://`, `memory://`, `artifact://`, `skc://`, `agent://`, `local://`), and same-turn `invoke_skc_tool` / next-turn session refresh for dynamically discovered tools (`search_tool_bm25`), while inlining rendered `SKILL.md` instructions on `skill` tool execution.
- Added `providers.antigravityYolo` setting (default `true`, configurable in `/settings`) to auto-approve Antigravity ACP tool permission prompts (`--dangerously-skip-permissions` on staged Cask launches plus runtime `requestPermission` auto-approval), an autonomous alternate-model permission reviewer fallback (`packages/coding-agent/src/antigravity/permission-reviewer.ts`) when YOLO is disabled so only irreversible high-risk actions escalate to the user, and a strict `"read-only"` permission policy for read-only subagent roles (`architect`, `planner`, `critic`).
- Enabled isolated per-subagent `AntigravityAcpRuntime` instances and worker hydration so other main models, parallel subagents, specialty model routes, and Octo workers can execute `antigravity-acp` models concurrently without colliding with the parent session.
- Bundled `givemotion` (`givemotion/givemotion`, `5d7080a`, MIT) into `ui-skills` for programmatic HTML/CSS/JS-to-MP4 motion graphics and explainer/promo video generation (`npx givemotion check/review/render`), with core references inlined and keyword auto-routing.
- Added live Antigravity quota reporting (`packages/coding-agent/src/antigravity/usage.ts`, powered by `agy usage --json`) integrated into `AgentSession.fetchUsageReports()` so `/usage` and budget trackers surface real 5-hour and weekly remaining percentages and reset timestamps.
- Added `skc night` (`status`, `ideas`, `pin`, `run`, `report`, `replay`) overnight autonomous mode (`packages/coding-agent/src/night/`): mines pinned tasks, SKC sessions, markdown checklists, source `TODO`/`FIXME` comments, and GitHub issues with secret redaction; runs unattended Self-Grill (`GRILL.md` with `Source: guess` tagging → `SPEC.md`) and Build/Verify (`NOTES.md` → `DONE.md`) inside isolated git worktrees with branch-scoped push blocking, OS wake locks (`caffeinate` / `systemd-inhibit`), periodic local git checkpoints, multi-provider quota failover and reset recovery, compressed event replay, and morning `REPORT.md` synthesis.
- Bundled two Apache-2.0 skills from `google-gemini/demolab` (`482f4ef`): `deep-research` (parallel multi-agent primary-source research under `craft-skills`, with SKC `task`/`specialty: "research"` overlay and keyword auto-routing) and `gemini-frontend-design` (Gemini-4-tuned frontend design companion under `ui-skills`, preserving `stageshow` as design center).
- Upgraded bundled `miqdadbadjuber/anti-slop` skills (`antislop`, `antislop-ui`, `antislop-human`, `antislop-layoutmobile`, `antislop-copywriting`) from `v3.2.32` (`7f6a03d`) to `v4.1.1` (`823aa67`).

### Fixed

- Fixed Homebrew Cask `antigravity-cli` staging when launching `skc` from `$HOME` (or any ancestor directory of `agentDir`), passed `--include-default-customizations=false` on staged launches, and distinguished missing CLI vs code-signature failure vs staging-path errors during `/login google`.
- Increased the Antigravity ACP system prompt append budget to 48,000 characters with section-preserving compaction so `<skc-runtime>`, `<delegation>`, `<soul>`, and `[PROJECT]` rules are preserved instead of truncated.

## [0.9.0] - 2026-12-14

### Breaking Changes

- Complete SKC-native brand cutover (no legacy aliases):
  - Renamed `/goal` (Goal Mode, `goal` tool, `goal.*` settings, `goal_updated` events) to `/mission` (`mission` tool, `mission.*` settings, `mission_updated` events) while keeping Voyage ledger goals and Sonar `"goal"` ambiguity scoring intact.
  - Renamed `skc rlm` to `skc lab` (`.skc/_session-<id>/lab/`).
  - Renamed `/btw` (`notifications.telegram.btw.enabled`, `btw:` request IDs) to `/aside` (`notifications.telegram.aside.enabled`, `aside:` request IDs).
  - Renamed `hindsight.*` settings (`HINDSIGHT_*` env vars, `memory.backend: "hindsight"`, `/memory mm`) to `recall.*` (`SKC_RECALL_*`, `memory.backend: "recall"`, `/memory models`).
  - Renamed `ttsr.*` settings (`ttsr_injection` / `ttsr_triggered` events) to `streamRules.*` (`stream_rule_injection` / `stream_rule_triggered`).
  - Migrated all `PI_*` environment variables to `SKC_*` (`SKC_TERMINAL_NOTIFICATIONS`, `SKC_EVAL_SESSION_FILE`, `SKC_OPENAI_CODE_*`, `SKC_COMPILED`, etc.), renamed `icon.pi` to `icon.skc`, removed the legacy `"pi"` status-line segment, and renamed `skills.enablePi*` to `skills.enableSkc*`.
  - Renamed internal Rust crates and native artifacts from `pi-{natives,shell,ast,iso}` (`pi_natives.*.node`, `__piNatives*`) to `skc-{natives,shell,ast,iso}` (`skc_natives.*.node`, `__skcNatives*`), `@sayknow-cli/ai` CLI bin from `pi-ai` to `skc-ai`, and `python/roboskc` (`Dockerfile.roboskc*`) to `python/skc-bot` (`Dockerfile.skc-bot*`).

### Added

- Expanded `task.modelRouting.specialtyModels` from 5 to 9 specialties (`backendArchitecture`, `frontendDesign`, `research`, `implementation`, `frontendImplementation`, `debugging`, `testing`, `review`, `security`) across `/model`, `task` tool schema, auto-routing classifier, JSON schemas, and all 7 locales, while expanding `architect` eligibility to `review`, `security`, `debugging`, and `research`.

### Fixed

- Surface a visible `auth_unavailable` model substitution warning (and record `unauthenticated` instead of `unknown_model`) in `resolveModelOverrideWithAuthFallback` when an explicitly configured specialty/role model exists in the catalog without active credentials and falls back to the next entry in the chain.
- Automatically enable `<delegation>` guidance and surface configured specialties in the main system prompt whenever the user has configured `task.agentModelOverrides` or `task.modelRouting.specialtyModels` (unless `task.eager` is explicitly set to `false`).
- Pass the active session's `preferredProvider` and `sessionId` to `createDecisionService` in `TaskTool` so auto-routing selects fast small models from the user's active provider first.

## [0.8.14] - 2026-12-13

### Fixed

- Pass a sanitized `PATH` (external absolute directories outside the workspace/git root only) and `SHELL` to the SKC-integrated `antigravity-acp` runtime while continuing to block provider API key env vars (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`) and relative/workspace `PATH` entries, fixing shell command execution (`git`, `bun`, etc.) inside SKC TUI.
- Queue early interactive user submissions received during TUI startup before `getUserInput()` enters its main loop so fast first prompts are not silently dropped.

## [0.8.13] - 2026-12-12

### Added

- Native `antigravity-acp` provider integration inside SKC's main TUI (`packages/coding-agent/src/antigravity/acp-runtime.ts`): `/login google` (and `/login antigravity-acp`) signs in through the official `antigravity-cli acp` server without suspending the TUI or dropping into a separate `agy>` shell, discovers and registers live account models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, etc.) and thinking levels in `ModelRegistry`, switches the active SKC model immediately, caches non-secret provider metadata for zero-subprocess startup hydration, and supports `/logout google` / `/logout antigravity-acp`.
- Interactive TUI permission selection (`Allow` / `Decline`), inline completed tool activity lines (`↳ Antigravity · <title>`), automatic zero-token session title sync from ACP `session_info_update`, SKC `/plan` mode synchronization, and mid-session conversation handoff when switching into `antigravity-acp`.

### Fixed

- Exclude `antigravity-acp` models from background forced-tool session title generation in `title-generator.ts` so background title requests do not contend with or reset the live ACP session.

## [0.8.12] - 2026-12-12

### Fixed

- Restore `logger.warn` spy in `settings-retry-fallback-migration.test.ts` so `sonar-mutation-guard.test.ts` does not observe leaked warning calls across 16-way CI test shards (`sayknow-v0.8.11` failed CI before publish; re-released as `0.8.12`).

## [0.8.11] - 2026-12-12

### Fixed

- Update `scripts/release.ts` to refresh `bun.lock` in place and verify `bun install --frozen-lockfile` before tagging, re-releasing the `0.8.10` changes as `0.8.11` (`sayknow-v0.8.10` failed in CI before npm publish).

## [0.8.10] - 2026-12-12

### Added

- `bash` supports an optional `notify_after` (seconds) parameter for background jobs to send a one-shot "still running" progress notification without killing the process, auto-cancelling if the command finishes earlier.
- `cron` (`op: "create"`) supports an optional `cancel_on_job_id` parameter to auto-cancel a scheduled check with zero turns if the watched background job finishes first.
- `job` supports `since` (incremental byte-offset cursor for `tail`) and `max_chars` (bounded output tail cap).
- `skc voyage create-goals` supports `--scope-paths-json` (with optional `--scope-surfaces-json` and `--integration-base-ref`) to auto-resolve Git object format and base OID while keeping path ownership explicit.
- `skc voyage expand-scope` allows strictly additive, ledger-audited scope expansion (`boundary_scope_expanded`) on active goals while preserving the original frozen baseline and bumping generation so fresh terminal verification is required when legitimate new files enter scope mid-run.
- Bundle four on-demand engineering craft skills (`wish`, `text-debt`, `gardener`, `seven-layers`) under `packages/coding-agent/src/defaults/skc/craft-skills` with narrow prompt keyword routing, CLI inspection (`skc skills list`/`read`), and refined always-on determinism-before-prose doctrine in `system-prompt.md` (keeping the four public workflows unchanged).

### Changed

- Async job completion previews and `job` completed-output snapshots bound large outputs to head + tail (first 1,000 + last 3,000 characters) so final CI/build/test outcomes are visible without an extra artifact-read turn.
- `subagent` (`action: "await"`) default timeout increased from 30s to 120s to avoid repetitive 30-second wake-up loops during normal subagent runs.
- Persistent `monitor` streams suppress consecutive identical lines and coalesce rapid bursts over a 2-second cooldown window while preserving complete captured output and flushing the final line on exit.
- `todo_write` task lookup falls back to a unique whitespace-normalized match when exact matching fails.
- Tool guidance for `bash`, `job`, `monitor`, `subagent`, and `octo` directs long waits to use single completion delivery, `notify_after`, or change-only `monitor` streams instead of short polling loops.
- Idle async result delivery in `YieldQueue` coalesces sibling background completions finishing within a short window (150ms, with up to 250ms delivery drain) into a single follow-up turn while keeping single-job wakeups immediate.
- Consolidate Google login in `/login` to **Google Antigravity (ACP)** only, retiring the legacy `google-gemini-cli` and `google-antigravity` entries from `/login` while keeping `/logout` able to clear previously stored credentials.
- Update the bundled `security-review` skill's upstream `usestrix/strix` methodology from `1.7.1` (`685bbc8`) to `1.8.0` (`eb4e683`), bringing in Strix 1.8.0's strengthened `fix_verification.md` (coverage inventory, caller impact classification, unverified outside-repo claim rules, executed check gate, guard inspection, and operator pre-merge checklist) and mapping `code_locations`/`fix_pr_body` in the SKC overlay while keeping all SKC scope rules and existing red-team functionality intact.

### Fixed

- Make `pruneSupersededVolatileProjectContext` and `pruneSupersededMaintenanceReminders` idempotent on already-pruned entries so repeated maintenance checks do not trigger redundant session rewrites, mode-context re-injection (prompt-cache busting), or Codex session resets.
- Implement real timeout waiting and optional `after_event_id` cursor support in `awaitSkcOctoEvent` (`skc octo api await-event`) instead of ignoring `timeout_ms`.
- Forward explicit `sessionId` consistently through `checkpointVoyageGoal`, `checkpointAndContinueVoyageGoal`, `steer`, `recordVoyageReviewBlockers`, and `recordVoyageBlockerClassification` so multi-session Voyage operations stay isolated.
- Fix macOS Homebrew Antigravity CLI signature verification in `withInstalledAntigravityCli` by prefixing the `codesign -R` inline requirement string with `=` so official `antigravity-cli` installations are discovered instead of failing with `invalid requirement specification`.

## [0.8.9] - 2026-12-10

### Changed

- Blueprint reviewers record the exact plan they reviewed so a resumed pass can reuse matching verdicts without repeating the review.
- Voyage chooses a shared validation boundary when creating related goals, keeping targeted checks on each change and full review at the final batch member.
- Local `/login` can open Google Antigravity (ACP) from the official macOS Homebrew CLI installation without configuring a wrapper or server path.
- Active subagents appear below the transcript without moving input focus. From `Ctrl+S`, press `s` to observe the selected running subagent in a read-only tmux split.
- New aggregate Voyage runs pin the Git verification scope. Terminal review and QA results are tied to the frozen source; a source change invalidates those results. Existing legacy Voyage verification records are preserved for read-only inspection while new completion judgments require re-verification.

### Fixed

- Include the bridge client in npm installs so `skc` and `skc --tmux` can start.
- Use a window-qualified session target to avoid crashing tmux 3.2a during startup.
- Preserve long answers in native terminal scrollback on first paint and resize.
- Allow in-scope Git commits during Voyage runs, match terminal verification claims to the requested agent, and recover failed or orphaned proof reservations via generation retry.

## [0.8.8] - 2026-12-09

### Fixed

- Retry lookup of a temporarily missing Codex primary before a follow-up prompt, without switching models or requiring manual reselection.

## [0.8.7] - 2026-12-08

### Added

- SDK hosts can select a memory namespace for a persistent session, explicitly consolidate its owned rollouts, and clear the namespace without clearing another namespace in the same workspace.
- SDK hosts can issue seven read-only LSP queries through `getOrCreateReadOnlyClient`. Hosts must supply the confined launch configuration and approve server startup; the SDK does not provide an OS sandbox.

## [0.8.6] - 2026-12-08

### Fixed

- Refresh the Codex account model catalog before reporting a saved primary model unavailable at startup, without switching to a different model.

## [0.8.5] - 2026-12-06

### Added

- `skc antigravity --server <absolute-path>` opens a separate interactive session with Google's official Antigravity ACP server. Sign-in uses the server's browser flow, with no Gemini API key fallback. `/models` lists the models reported for that session.
- Local `/login` can open Antigravity when `SKC_ANTIGRAVITY_ACP_SERVER` points to a trusted official executable. Exiting ACP returns to the existing SKC session without changing its model or OAuth login.
- Bounded code reviews resolve the target before delegating to the read-only `architect` role, ask only about missing details that change the review, and report evidence and review status separately. The handoff pattern was inspired by [oheasy](https://github.com/fivetaku/oheasy).

### Fixed

- Retry the saved Codex or Claude primary once startup providers finish loading, without silently switching to another model. If the primary is still unavailable, keep the session open for manual selection.

## [0.8.4] - 2026-12-02

### Fixed

- Build the macOS ARM64 binary with Bun 1.4.5 to restore screenshot capture on macOS 27. Package installations with an older Bun now suggest upgrading Bun when capture fails despite Screen Recording access.
- Check macOS computer-use permissions before attempting an action. Capture-only requests ask for Screen Recording, while input requests name all missing grants.
## [0.8.3] - 2026-12-01

### Fixed

- Keep interactive startup available when the configured or restored Codex or Claude primary cannot be selected. Show a manual model-selection hint without automatically switching providers.
## [0.8.2] - 2026-12-01

### Fixed

- Keep the current model in regular Codex and Claude sessions unless the provider confirms that usage or credits are exhausted. Missing credentials, generic rate limits, and temporary failures no longer trigger automatic model switches.

## [0.8.0] - 2026-11-29

### Breaking Changes

- The workflows are now `sonar`, `blueprint`, `voyage`, and `octo` everywhere, and the old names `deep-interview`, `ralplan`, `ultragoal`, and `team` are gone. There are no aliases and no migration; old names are treated as ordinary unknown names.
  - Commands: `skc deep-interview|ralplan|ultragoal|team` are now `skc sonar|blueprint|voyage|octo`. The root `--team`/`--team-size` flags are removed. An old command word is no longer a command: `skc <old> --help` prints the root help, and `skc <old> …` starts an ordinary session with that text as the prompt. Role agents' restricted bash allows `skc blueprint --write ... --artifact-env SKC_BLUEPRINT_ARTIFACT` instead of `skc ralplan --write ... SKC_RALPLAN_ARTIFACT`.
  - Activation: `$deep-interview`, `$ralplan`, `$ultragoal`, `$team`, the bare `ultragoal` keyword, the "deep interview" trigger phrase, `/skill:<old>` and skill-tool calls with old names no longer activate anything. Use `$sonar`, `$blueprint`, `$voyage`, `$octo` and `/skill:<new>`.
  - State: `skc state <old>` is rejected. State lives at `state/<new>-state.json`, `.skc/_session-*/voyage/`, `specs/sonar-<slug>.md`, `plans/blueprint/<run-id>/`, `state/octo/`, and `reports/octo-commit-hygiene/`. Existing `state/deep-interview-state.json`, `ultragoal/`, `plans/ralplan/`, `state/team/` trees, gate stores, and Octo configs are not read. The repo `.gitignore` entries are `.skc/blueprint/` and `.skc/voyage/`.
  - Settings: `skc.deep-interview.ambiguityThreshold`, `skc.ralplan.maxIterations`, and `skc.ralplan.maxReviewPassesPerLane` are now `skc.sonar.ambiguityThreshold`, `skc.blueprint.maxIterations`, and `skc.blueprint.maxReviewPassesPerLane`; old keys are ignored.
  - Environment: `SKC_RALPLAN_ARTIFACT` is `SKC_BLUEPRINT_ARTIFACT`, `SKC_ULTRAGOAL_REPLAY` is `SKC_VOYAGE_REPLAY`, and every `SKC_TEAM_*` variable is `SKC_OCTO_*` with the same suffix (`SKC_OCTO_STATE_ROOT`, `SKC_OCTO_TMUX_COMMAND`, `SKC_OCTO_WORKER_COMMAND`, `SKC_OCTO_WORKER_CLI`, `SKC_OCTO_WORKER_CLI_MAP`, `SKC_OCTO_HEARTBEAT_STALE_MS`, `SKC_OCTO_INTERNAL_WORKER`, `SKC_OCTO_NAME`, `SKC_OCTO_WORKER_ID`, `SKC_OCTO_LEADER_CWD`, `SKC_OCTO_DISPLAY_NAME`, `SKC_OCTO_WORKTREE_PATH`, `SKC_OCTO_WORKER_MEMORY_GUARD_PATH`, `SKC_OCTO_NUDGE_COOLDOWN_MS`, `SKC_OCTO_STARTUP_GRACE_MS`); workers are launched with `SKC_OCTO_WORKER` instead of `SKC_TEAM_WORKER`. Old variables are ignored.
  - RPC and workflow gates: gate stages are `sonar|blueprint|voyage` (reserved `octo`), compound stages `<stage>:approval|signoff`, gate ids `wg_<run>_<stage>_<seq>`; the ask tool's `workflowGate.stage` enum and the `sonar` metadata key replace the old values (`deepInterview`). Persisted gates with old stages are invalid.
  - Octo wire format: `team_name`/`teamName` and `team_state_root` are `octo_name` and `octo_state_root`; events `team_started|team_shutdown|team_liveness_recovery|team_start_failed|team_runtime` are `octo_*`; the GC store key `team_workers` is `octo_workers`; error codes `missing_team_name`, `invalid_team_worker_count`, `team_config_not_found`, `team_mutation_capability_required|revoked`, `team_lane_requires_worker`, and `ambiguous_team_lane_split` use `octo`; the `sync-team-summary` verb is `sync-octo-summary`.
  - Machine output: `ultragoal next-action=` is `voyage next-action=`, `ultragoal complete all=true` is `voyage complete all=true`, `ralplan seed run_id=` is `blueprint seed run_id=`, `deep-interview spec_path=` is `sonar spec_path=`, `handoff=ralplan` is `handoff=blueprint`, stop reasons `skc_skill_deep_interview_*` are `skc_skill_sonar_*`, and state writer ids use the new names.
  - Integrations: the MCP tool `skc_delegate_team` is `skc_delegate_octo`; re-run `skc setup claude` / `skc setup codex` and reinstall the host plugin (`/plugin install sayknow-cli`, `codex plugin add sayknow-cli@sayknow-cli-local`). Hermes operator instructions name the new tools. Plugin subskills must use `binds_to: sonar|blueprint|voyage|octo`. Learned keyword entries for old IDs are dropped on load. Telegram-remote presets whose `taskTemplate` uses `/skill:ralplan` must be edited to `/skill:blueprint`.
  - Task tool: the `executionMode` legacy aliases `ultragoal-red-team` and `ultragoal_red_team` are removed; use `attack`.
  - Transcripts that start with the old `Deep Interview threshold:` line no longer render as interview cards.
  - Stale copies at `~/.skc/agent/skills/<old>/` or a project `.skc/skills/<old>/` now load as ordinary user skills. Delete them and run `skc setup defaults`.

## [0.7.28] - 2026-11-27

### Added

- The agent now finds installed skills on its own. When a session has skills from a project `.skc/skills` directory, your user skills directory, or `skills.customDirectories`, the system prompt tells the agent to call `skill_discovery` with a domain word (`rust testing`, `bun`) before language-, framework-, testing-, or tooling-specific work and to load a skill that fits. Sessions with only bundled skills get no extra prompt text.

### Fixed

- `skill_discovery` and the `skill` tool now search `skills.customDirectories`. Skills in those directories were in the session list, but discovery skipped them and reported nothing when `skills.enablePiUser` was off. They follow `skills.enabled`, `ignoredSkills`, `includeSkills`, and `disabledExtensions`, and a skill with the same name in a project or default user directory still wins.

## [0.7.27] - 2026-11-26

- The composer no longer shows clickable Attach and Send buttons. Keyboard submission, `@` file completion, and clipboard paste are unchanged.
- The welcome screen omits empty recent sessions and keeps model selection guidance on one row. The default status line prioritizes the active model and workspace, and fallback notices give the reason. Successful shell, evaluation, and file-search results fold to one preview row until expanded.
- Tool output expansion hints now use the configured shortcut and interface language, and disappear when the shortcut is unbound.
- The interactive update notice uses one row, with no border or extra blank line.
- Frontend design routing supplies demo and source links for relevant DesignBookmark Motion examples, so the agent can read and adapt a selected example on demand without adding a skill or bundling demo code.
- The four built-in workflows are now Sonar, Blueprint, Octo, and Voyage in command discovery. Existing command names and stored workflow IDs still work.
- Voyage accepts `review`, `verify`, `rerun`, `signoff`, `batchDeferred`, and `batchClose` in gate input, plus `--batch-json`, `--verify-json`, and executor `attack` mode. Legacy spellings still work. Gate receipts and Sonar state continue to write legacy keys. Default updates install renamed internal fragments alongside existing copies.
- Before switching to an automatically selected provider at turn start, retry an inconclusive credential lookup for the configured primary model once. If credentials still cannot be obtained, keep the primary selected and report the error. Explicit fallback chains and confirmed usage-limit fallback still work.

## [0.7.26] - 2026-11-24

### Added

- New `blue-octopus-light` theme, now the default light theme (`theme.light`). Previously light terminals reused the dark `blue-octopus` palette.
- The composer row now ends in `@ Attach` and a send action named for what the submit key does now (`↩ Send`, `↩ Steer`, or `↩ Queue`). Send is bold and in the accent color only when there is a draft, so the state also shows without color. With mouse reporting on, clicking Attach opens `@` file completion; the same mention attaches files and images. Clicking Send submits the draft the same way the submit key does, completing a partly typed slash command first. The actions hide when they would leave fewer than 40 cells for typing (about 60 columns, depending on the key labels and language).
- The bundled `security-review` skill now reviews coding-agent configuration as its own surface: `AGENTS.md`, `SYSTEM.md`, hooks, MCP servers, skills, extensions, and permission settings under `.skc/`, `~/.skc/agent/`, and the other harness directories SKC discovers. It checks for injected instructions, literal secrets, unsafe hooks, risky MCP server launches, and permission bypasses, and rates a committed project config above a setting in your own home directory. The check families follow AgentShield's rule taxonomy. When the AgentShield CLI is already installed, the review runs it locally; it never downloads it with `npx` or uses its auto-fix or remote analysis modes. Mentioning `agentshield` in a prompt also loads the skill.
- Bundled design skills `unslop` ([heydamir/unslop](https://github.com/heydamir/unslop), CC BY 4.0) and the antislop rules from [miqdadbadjuber/anti-slop](https://github.com/miqdadbadjuber/anti-slop) (MIT): `antislop`, `antislop-ui`, `antislop-human`, `antislop-layoutmobile`, and `antislop-copywriting`. They load automatically: `unslop` for screens that look AI-generated or vibecoded, `antislop` when you name it, `antislop-human` for accessibility and contrast, `antislop-layoutmobile` for breakpoints and reflow, and `antislop-copywriting` for interface copy. The antislop design skills bring the `antislop` core with them. In SKC, antislop picks its during or after mode from the request instead of asking every session. `antislop-code` is not included.

### Changed

- `dim` and `muted` text in every bundled theme now reaches at least 4.5:1 contrast against the background, so hints and setting descriptions stay readable.
- Theme icons are monochrome Unicode glyphs tinted by the theme instead of color emoji. Settings tabs show no icons in the Unicode preset, Plugins included; the Nerd Font and ASCII presets give every tab, including Notifications and Plugins, its own icon.
- The welcome screen replaces the box-drawing logo with a one-line Sayknow-CLI wordmark and puts recent sessions ahead of release notes and shortcuts. Build metadata and shortcut labels drop as whole units when space is tight. The model, directory, and version stay on the status line; the welcome screen still prompts users to choose a model when none is set.
- The idle composer placeholder shows only the newline hint. Steer and Queue keys appear only while the agent is busy. Thinking, model, and history hints remain on the welcome key row and in the `?` keymap.
- The status line labels its values: the context percentage next to the model carries the context icon, and subscription billing reads `subscription` instead of `(sub)`.
- The settings title, tab hint, footer hint, and on/off values are translated. Boolean settings show `on`/`off` instead of `true`/`false`, while the stored values are unchanged. About 80 previously untranslated setting labels now have translations in ko, ja, zh, de, es, and fr; Korean also gets the descriptions.
- Settings keep the active tab bracketed and visible on one line, including on narrow terminals and without color. The main panel explains how to switch tabs and close it, and model defaults and unset model profiles have readable values.
- Custom `Alt+0`–`Alt+9` bindings, including tool expansion, accept the legacy Escape-prefixed digit encoding in addition to CSI-u and modifyOtherKeys.
- Numeric keypad digits and operators type text in Kitty-protocol terminals that omit the Num Lock bit, such as Ghostty, WezTerm, and kitty, and in application-keypad mode (`ESC O q`). Previously keypad `1` could act as End. Keypad keys held with Ctrl or Alt keep their navigation meaning.
- Markdown tables draw a rule between body rows only when a row wraps.
- Status-line action hints (`⌃P Open command palette` and similar) and the settings `Preview:` label follow the UI language.
- A legacy flat `theme: light` setting now migrates to `blue-octopus-light` instead of the dark `blue-octopus` palette. A `theme.light: blue-octopus` value saved by an earlier migration is kept as an explicit choice; select `blue-octopus-light` under Settings › Appearance to switch.
- User-facing text no longer uses em dashes. Model-facing prompts, tool descriptions, tool results, and machine-read output (ultragoal and team runtime messages, `skc session --json` error details, daemon result lines) keep their wording, as does the transcript's `New output — type to follow` notice.
- The status line drops contextual action hints before the version when space runs out, so the version stays visible at common widths.
- The settings tab bar fits more tabs per row; in Korean all tabs fit on one row at 110 columns.
- When the composer placeholder's key hints don't fit, whole hints are dropped from the end instead of cutting one mid-label (`⌃C: Cle…`).
- When an automatic resume is cancelled because session state changed while its checkpoint was saved, the `auto_resume_abandoned` log entry now lists what changed: `disposed`, `prompt_generation`, `messages_replaced`, or `tail_changed`. It also records the role of the last message.
- Deep-interview now offers a standing `This is enough, stop at current ambiguity (X%)` option as the last choice on every interview-round question from round 1, regardless of the ambiguity score, so you can end the interview without typing "stop". Choosing it records `exit_reason: "user_enough"` with the ambiguity at exit, shows the remaining weakest dimensions as a residual-risk warning when ambiguity is still above the threshold, and then writes the spec as usual. The spec reports the exit reason, the ambiguity at exit, and a Residual Risks section. The previous round-3 minimum for early exit is removed. "stop", "cancel", and "abort" still stop immediately and save state for resume without writing a spec.
- Ultragoal groups blocking review findings and focuses intermediate checks on the fix and affected behavior. Naming, wording, formatting, or style polish that cannot change behavior, interfaces, output, or workflow instructions no longer reopens work, and the final full verification gate is unchanged.

### Fixed

- A `task` call that fails or times out before returning a result no longer triggers `details.results.length` errors in the transcript. The renderer shows the tool's error text.
- On macOS, `skc` now relaunches with a clean environment when any `MallocStackLogging*` variable is set, including `MallocStackLoggingLite` and `MallocStackLoggingDirectory`. Previously only `MallocStackLogging` and `MallocStackLoggingNoCompact` were detected. With the other names, every bash command printed `MallocStackLogging: can't turn off malloc stack logging because it was not enabled.` into the TUI.
- Shift+Enter keeps inserting a newline after the first message in terminals that reset keyboard modes at a shell prompt, such as Tern. Rendered user messages no longer carry OSC 133 shell-prompt marks, which told the terminal SKC had exited and made it drop the Kitty keyboard flags.
- With two or more queued steers, Esc during the continuation that delivered the first steer now silently interrupts and injects the next one instead of hard-aborting the turn and dumping it into the composer. A second Esc before the consumed steer is delivered still cancels and restores the queue to the composer.

## [0.7.25] - 2026-11-17

### Fixed

- Rendering a streamed multi-question `ask` call no longer throws `text.trim` errors before a question body arrives. Completed questions remain visible while later questions are still streaming; execution-time question validation is unchanged.
- Normal compaction checks no longer load the full transcript just to rule out an old overflow. Codex remote compaction switches to the existing summary path after a 60-second network deadline; user cancellation still stops compaction.

## [0.7.24] - 2026-11-13

### Changed

- A subagent's line in the live panel above the input now says what it is doing (for example "Running chromium stall control") instead of the start of its raw command. Subagents launched from an interactive session now fill the `_i` intent field, which they skipped before because they have no UI of their own. Sessions without a UI, such as print mode and RPC, still skip it, and `tools.intentTracing: false` still turns it off everywhere. Each subagent tool call costs a few more output tokens.

## [0.7.23] - 2026-11-12

### Fixed

- Reading a PDF works again. SKC pointed mupdf at its bundled 1.28.1 wasm in every install, but npm and bun installs resolve mupdf through markit-ai's `^1.27.0` range, and a loader from any other release (1.28.0, 1.28.6) cannot run that wasm (`m_[_] is not a function`). The bundled wasm is now used by compiled binaries only; other installs use the wasm that ships with the mupdf they resolved. 0.7.22 binaries were built with mupdf 1.28.6 and had the same failure; the build now pins mupdf to 1.28.1.

## [0.7.22] - 2026-11-12

### Added

- A bundled `security-review` skill for a white-box security review of your own codebase, diff or pull request, adapted from the source-review methodology of [usestrix/strix](https://github.com/usestrix/strix) (Apache-2.0, 1.7.1). It enumerates candidates from source, closes each one as confirmed, ruled out by a named control or an open proof gap, calibrates severity, and gates a fix on verification. Prompts like "security review", "audit this PR for vulnerabilities", "보안 검사" or "취약점 점검" route to it, with matching phrases in Japanese, Chinese, Spanish, French and German. It reviews only code you own, stays read-only unless you ask for a fix, and never tests a running system. The Strix runtime (Docker sandbox, proxy, browser) and its live-testing playbooks are not bundled.
- `task.cacheRetention` (`inherit`, `none`, `short`, `long`; default `inherit`) sets the prompt-cache retention of task-tool subagent requests without touching the main session. Anthropic bills a 1h cache write at 2x input and a 5m write at 1.25x, so `short` costs less when subagents rarely pause longer than 5 minutes.
- `compaction.pruneMinHeadroomPercent` (default `20`) sets how much of the compaction threshold a tool-output prune must leave free to run instead of compaction; `0` restores the previous behaviour.

### Fixed

- A session at its compaction threshold no longer re-writes its whole prompt cache every few requests. Tool-output pruning used to run whenever it got the context back under the threshold, even by a few thousand tokens; each such prune changed cached history, so the next request re-wrote the entire prompt, and the session was back at the threshold shortly after. Pruning now runs only when it leaves 20% of the threshold free, and the session compacts otherwise.

## [0.7.18] - 2026-11-09

### Added

- Paul Bakaus's [Impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0, 4.8.1) is now bundled as `impeccable`, the design steering vocabulary: `polish`, `bolder`, `quieter`, `distill`, `clarify`, `colorize`, `typeset`, `layout`, `harden`, `adapt`, `critique` and `audit`. Only the 17 engine-free references are inlined. The detector engine, live mode and hooks need a downloaded native binary, so they are not bundled and the skill takes upstream's "launcher unavailable" path. Prompts like "polish the dashboard", "make it bolder", "UI critique" or "디자인 리뷰" route to it after `stageshow`.
- A `motionsites-web-builder` skill for landing pages, marketing sites, cinematic hero sections and Lovable/Bolt/v0 build prompts, adapted from the MIT part of [Motionsites-AI/claude-skill](https://github.com/Motionsites-AI/claude-skill). It bundles the spec template, craft rules, review rubric, builder and media guides and the technique index; the agent reads the 58 technique recipes on demand from the pinned upstream commit. The (c) MotionSites examples and media and the upstream paid-upgrade ad block are not shipped.

## [0.7.17] - 2026-11-05

### Added

- Benji Taylor's [Stageshow](https://benji.org/stageshow) skill (MIT, 1.1.1) is now bundled as `stageshow` and is the design center for all frontend work: every frontend prompt routes to `stageshow` first, then the matching specialized skill, then `emil-design-eng`, and the system and executor prompts require it for real product UI as well as faux UI. Its `SKILL.md` ships with every `references/*.md` file inlined; the React kit, gold examples and filming scripts are not bundled, so for faux UI builds the agent installs the full skill into the project itself. The earlier adapted Stageshow section in `emil-design-eng` is replaced by a pointer to `stageshow`. The routing directive now quotes the prompt text that matched instead of the skill name.

### Fixed

- A turn that streamed only blank text before failing is now dropped and retried on the same model instead of stopping the session. Long Grok sessions hit this when grok-4.7 degenerated into a few thousand whitespace tokens and xAI aborted the stream with "Internal error during token generation"; the whitespace counted as visible output, so neither retry nor auto-resume ran. A code-less "internal error" also now counts as a server failure for the default retry policy.

## [0.7.16] - 2026-11-03

### Fixed

- Upgrading now replaces a Telegram daemon that is already running from an older release, so the rejected-token poll pause from 0.7.15 takes effect without a manual daemon restart. The daemon serving epoch moves to 4 and the generation to 32; the next session start reloads an epoch-3 daemon.

## [0.7.15] - 2026-11-03

### Added

- The bundled `emil-design-eng` skill now carries mandatory rules for faux product UI (hero demos, feature cards, bento grids, cursor walkthroughs), adapted from Benji Taylor's [Stageshow](https://benji.org/stageshow) (MIT). Depicted UI feedback keeps the skill's existing timing and easing; only storytelling motion runs slower. For a faux UI build the agent installs the full Stageshow skill and kit into the project itself. Prompts such as "hero demo", "bento grid", "mocked dashboard", "제품 데모" now route to the skill.

### Fixed

- The Telegram daemon no longer polls `getUpdates` every second when Telegram rejects the bot token (401 revoked or 404 deleted bot). Polling pauses with exponential backoff (1 minute up to 30 minutes), the rejection is logged once with a re-pair hint, and `skc notify health` reports a `telegram_auth` error until a poll succeeds or the bot is re-paired.

## [0.7.14] - 2026-11-02

### Changed

- Inside a tool loop, auto-compaction no longer fires at a lowered `compaction.thresholdTokens` on large-window models. A configured threshold (e.g. 150K on a 1M-token model) now applies at answer boundaries (end of a run, before the next prompt); mid-run, compaction waits until the default ceiling (300K) or the model's usable window, whichever is lower. Models whose usable window is at or below the ceiling still compact mid-run at the configured threshold.
- Threshold compaction after a finished answer (`stop` with no tool calls) no longer prompts an extra continuation turn. A continuation is still sent when the answer was cut off (for example `length`).

### Fixed

- After compaction, the active SKC workflow skill (`ultragoal`, `deep-interview`, `ralplan`, `team`) gets its instructions back automatically, so the agent no longer re-reads `SKILL.md` after every compaction. The instructions are restored only for a skill invoked on the current branch and only when they are not already in context.
- The Telegram daemon no longer logs a warning every few seconds when the bot token is rejected (`getChat` 401). It retries the paired-chat privacy check with exponential backoff (15s up to 10 minutes) and logs each distinct failure once.
- `ask` no longer crashes with `theme.checkbox` undefined in headless and SDK runs.
- macOS: coordinator MCP `skc_coordinator_read_artifact` works on macOS. It previously refused every artifact because identity checks needed `/proc`; it now resolves the opened handle through `/dev/fd` and verifies the device and inode.
- macOS: reusing an existing session import returns the same canonical path (`/private/var/...`) as a fresh import.

## [0.7.13] - 2026-10-26

### Fixed

- A transient failure (e.g. `The socket connection was closed unexpectedly`) that cut off a tool call before it ran no longer ends the step with only a failed tool row. When the attempt streamed no answer text, automatic retry, `/retry`, and restart resume drop the cut-off call with its placeholder error result and ask the same model again; the call is never executed or replayed. When answer text was already shown, the step still stops, and a warning now says it was not resumed automatically.

## [0.7.12] - 2026-10-24

### Added

- `reverse_engineer` tool: when you give a link, app, or binary and ask SKC to build one like it ("make this", "참고해서 만들어줘", "똑같이 만들어줘"), the agent inspects the shipped product with [REA](https://github.com/morluto/rea) (`rea-agents@6.7.0`, run through npx/bunx on first use) and builds from the evidence. The tool is hidden until such a request and is not used otherwise. Commands that change the host or a device, open debugger consoles, or drive the user's running apps are not exposed. Disable it with `reverseEngineer.enabled: false`.

### Fixed

- `search_tool_bm25` no longer reports an empty result when the matching tool is already active. It lists such tools in `already_active_tools`, so the model uses the tool instead of concluding it is unavailable.

## [0.7.11] - 2026-10-22

### Fixed

- Signed `thinking` and `redactedThinking` blocks stay inline in the session instead of being moved to the resident text cache. A lost cache file was replaced with placeholder text under the original signature, and Anthropic then rejected every request with `Invalid signature in thinking block`. Sessions that already lost such a blob now drop that reasoning block (text and signature together) instead of replaying the placeholder.
- Auto-compaction no longer fails with `Missing resident text blob` when old history already lost a resident blob; the spilled copy records the missing-content placeholder, so compaction can still replace the damaged history.
- A failed `/fork` rolled back to entries that still pointed into the resident store the fork had just disposed, so every large string in the session became unreadable afterwards. The rollback now restores the materialized entries.

## [0.7.10] - 2026-10-20

### Added

- Bundled plugin `verification-receipts` (`packages/coding-agent/bundles/verification-receipts`, checkout install with `skc plugin install ... --user`). It adds `verification_run` (bun test or node --test on explicit files, per-file attribution, immutable freshness-bound receipts in a private store), `verification_status` and `verification_loop`, plus hooks that record a delegation gate when a background `task` starts and remind when it finishes. Advisory only; node:test needs Node 24.11.1 or newer.
- `gitlab` tool (opt-in with `gitlab.enabled`, registered when `glab` is installed): `mr_create` (returns an existing open MR instead of a duplicate, never prompts), `mr_view`, `mr_list`, and `ci_status` for gitlab.com and self-hosted instances known to `glab auth login`.

### Fixed

- `--tools` naming a plugin-bundle, custom, or MCP tool no longer disables every tool. The parser dropped names that were not built-in, so `--tools verification_run` became an empty allowlist (the zero-tool selection), and a plugin tool requested by name was quarantined as a collision with its own request. Names now resolve against the session registry, which logs the unknown ones.

## [0.7.9] - 2026-10-17

### Fixed

- The stream-stall hint now suggests an idle timeout longer than the one that fired (twice the larger of the configured override and the longest built-in window). It previously suggested `PI_STREAM_IDLE_TIMEOUT_MS=300000`, which equals Anthropic's built-in window and changed nothing.
- Managed fallback now treats Z.AI error `1113` (insufficient balance or no resource package) as exhausted quota and advances after one upstream request instead of retrying the same model until the step budget is spent.
- After compaction or another Codex history rewrite, the first WebSocket request now starts from a fresh provider-visible baseline instead of inheriting stale connection context and eventually failing with `context_length_exceeded`.
- Session storage on macOS accepts paths named through OS-owned links such as `/var` → `/private/var` and `/tmp` → `/private/tmp`. Managed roots are canonical, so a session or agent directory under the system temp dir was rejected as `Managed path escapes configured root` or `Unsafe reparse storage path`. Only root-owned links in root-owned, non-world-writable directories are exempt; user-created links anywhere in the path are still refused.

## [0.7.8] - 2026-10-09

### Fixed

- Hiding thinking blocks (`hideThinkingBlock`) no longer asks the provider to omit reasoning from the stream. With Anthropic `display: "omitted"` (or an OpenAI null reasoning summary) a long thinking phase streamed only keepalives, and the idle watchdog cut healthy answers as `Anthropic stream stalled while waiting for the next event` at exactly its limit. Thinking is now hidden locally only.
- `skc --continue` no longer re-sends a step that stopped on a rate limit, quota, auth or terminal provider answer; restart resume applies the same failure eligibility as in-process resume.
- Throttle messages that quote a bare number (for example `500 requests per minute exceeded`) are never treated as a server 5xx for retry or resume.
- An explicit `retry()` after a stopped failure that streamed only thinking now drops that reasoning and asks the same model again.
- A model step that failed with a transient error (for example Anthropic `overloaded_error`) after streaming only thinking now retries on the same model instead of stopping. The failed reasoning is dropped, never replayed; thinking next to answer text or a tool call still stops with the output preserved. This works with default settings too (no `retry.*` keys), bounded by the same 7-request step budget; rate-limit and quota errors are not retried.
- `skc --continue` now actually resumes a step that a process exit interrupted. In 0.7.7 only a session picked from the bare `--resume` list reached the automatic resume; `--continue` opened the session idle. Other sessions still open idle, and `retry.autoResume: false` keeps every one of them idle.

## [0.7.7] - 2026-10-06

### Added

- An interrupted step now resumes once on its own without a new message, on the same model. This covers a restart with an unfinished step, and a transient failure after tools ran or part of the answer was shown. Tool calls whose outcome was not observed are never re-run. While any exist, the resumed turn may only use built-in read-only tools. Turn it off with `retry.autoResume: false`.
- A step now stops after 3 consecutive timeouts without any output (`retry.maxSilentTimeouts`) instead of spending its whole retry budget.

### Fixed

- Print mode, `/copy`, RPC, and SDK `session.last_assistant` now return the whole continued answer, including the preserved prefix.
- A session-owned model step now leaves request retries (including long `Retry-After` waits) to the session retry layer instead of waiting inside the provider SDK. After unobserved remote work is reported, no further resend is admitted for that step.
- An unanswered continuation instruction is no longer sent to the model after a new prompt. A continuation also stops if compaction removed the preserved prefix from the model context.
- Transient provider failures recover on the same model within one shared step budget (7 upstream requests, 15 minutes after the first failure) instead of retrying without a limit. A failure after public text keeps that text. On `openai-completions` and `anthropic-messages` models outside a managed fallback attempt, a plain-text tail continues from it on the same model; other cases pause with the output preserved until the next message. Completed tool calls are not re-run. Restarting a session never auto-sends an interrupted recovery.
- When a step has started remote credential or gateway work whose effects cannot be observed (broker credential refresh, custom OAuth refresh, pi-native gateway, Cursor agent run), a failure is no longer resent automatically and `/retry` is refused; send a new message to resume.
- Credential rotation and restore HTTP during recovery now counts against the same shared step budget, and runs only while that budget is active.

## [0.7.6] - 2026-10-05

### Fixed

- Session import keeps the real read error (e.g. `content_too_large`) when closing the source file also fails, instead of surfacing `EBADF: bad file descriptor, close`.

## [0.7.5] - 2026-10-05

### Fixed

- The launch card opens the full session list without a modifier chord: press ↓ past the recent sessions to an "All sessions…" row and Enter (or click it). On macOS the card names `/resume` instead of Option+R, which types a plain `r` on Korean and other non-US layouts.

## [0.7.4] - 2026-10-03

### Changed

- Automatic model fallback now switches models only when the current model's quota or credits are spent (`insufficient_quota`, `usage_limit_reached`, or a rate limit whose reset is longer than `retry.maxDelayMs`) or after repeated authentication failures. Network errors, timeouts, server errors and short rate limits retry the same model within its budget and then stop with the real provider error instead of silently switching models.
- An exhausted account rotates to another logged-in account of the same provider before the model is switched.

### Fixed

- Grok Build requests now present client version `1.0.13`; `0.2.33` was rejected by the proxy with HTTP 426. The wrapper's version wins over a stale configured header.
- Subagents inherit the language of the parent's latest user prompt, so English assignments, resumes and reminders no longer pull their reports into English; IRC auto-replies are written in the same language.

## [0.7.2] - 2026-09-29

### Changed

- The launch card is text-only: the wordmark starts at the left margin with model and workspace underneath. Removed its Sayo image, pixel/ASCII fallback, and idle dance after the mascot's kitty Unicode placeholders appeared as raw glyphs in a real terminal. The composer pet is unchanged.

## [0.7.1] - 2026-09-29

### Added

- Grok Build lists Grok 4.7 and Grok 4.7 Build Fast (both up to xhigh reasoning), which the Grok Build endpoint now serves; they were missing from the model picker because the Grok Build list is fixed in code.

## [0.7.0] - 2026-09-29

### Changed

- The pet is now Sayo, the Sayknow octopus. On kitty-graphics terminals (Ghostty, kitty, WezTerm) the composer pet is the Sayo image itself, one transformed image per pose: it tilts side to side when dancing, squashes on the "yay" beat, glances, blinks with drawn eyelids, and the blue pet cries real tears. The launch card shows Sayo as an image too (Ghostty and kitty outside tmux, through kitty Unicode placeholders, so the image scrolls and redraws with the text and dancing only changes a color). Sayo in orange is the new default and a third pet (`/pet`, `pet.mode: orange`); red and blue are hue shifts of the same image. Sixel terminals, tmux launch cards and plain text keep the pixel octopus, now also in orange. Pet frames are sent zlib-compressed.

## [0.6.9] - 2026-09-29

### Changed

- Tool results above 12 KB are now saved as an artifact and shown to the model as a head+tail view by default (`tools.maxInlineResultBytes`, was off; from upstream gajae #5966). Upstream's live A/B on four models cut tool-result text per task by 34–57% with task success unchanged (45/45). The full text stays readable through the artifact. When no artifact can be stored (standalone `skc read`), output is not cut. Totals and a read window's "Use :N to continue" hint survive a second cut, and images keep their position among content blocks.
- Auto-compaction with default settings now triggers at 300,000 tokens at most (from upstream gajae #6060). On million-token models the reserve-based limit let a session carry close to 1M tokens into every request. A configured `compaction.thresholdTokens` or `thresholdPercent`, adaptive compaction, and a model reached by context promotion keep their own limits. The kept-recent window is bounded below the new threshold so compaction still reduces the prompt. `/context` shows the threshold the session actually uses.

### Changed

- The pet on the launch card keeps dancing after the intro (the composer pet's working dance: sway left, right, rest, sparkle) for as long as its top row is on screen, and stops for good once the conversation pushes the card away. Frames only change five times per 1.6 s loop. `startup.skipLogoAnimation` still turns all launch motion off.

## [0.6.8] - 2026-09-29

### Fixed

- Much lower CPU while a turn is running, in skc and in the terminal. On kitty-graphics terminals (Ghostty, kitty, WezTerm) the composer pet re-sent its full image (~28 KB) after every screen write, and the working-message shimmer writes up to 60 times a second — about 1.7 MB/s of image data for the terminal to decode. The image is now placed again only when its pose, its cell, the screen's line count, a full redraw, or the terminal size changes (terminal output in a measured run: 214 → 25 KB/s). The shimmer runs at ~30 fps instead of 60: every tick redraws the whole UI, which in a long session costs as much as the rest of the turn (a 20,000-message transcript: 15.4% → 9.9% CPU). Sixel pets still redraw on every write; their frames are ~2 KB and live in the text cells.
- Anthropic OAuth requests sign the Claude Code fingerprint (`claude-cli/<version>`, `cc_version`) with the latest published Claude Code release instead of a version fixed at build time (from upstream gajae 804436c). Anthropic answers a stale fingerprint on newer models with HTTP 400 `claude_code_version_too_old`; this fork was still sending 2.1.283. The version is looked up in the background at most every 6 hours, cached at `~/.skc/cache/claude-code-version.json`, never delays a request, and never goes below the bundled floor (2.1.284). `SKC_CLAUDE_CODE_VERSION` pins it.
- Usage lookups for credential ranking are shared across `skc` windows and one-shot runs (from upstream gajae #5961). Each account's usage is fetched by one process at a time (a lease in agent.db); the others wait for that result instead of sending their own request. A failed lookup with nothing cached is remembered for about a minute, so neither this window nor its siblings keep probing an endpoint that is answering 429. A last-good report older than 24 h is no longer reused on failure. `skc -p` and other non-interactive runs rank accounts only from reports already cached and never call the usage endpoints.
- Managed fallback no longer spends a request on an account it already knows is exhausted. With several accounts for one provider and all of them at their usage limit, the chain used to retry the same model on an exhausted account until its attempts ran out; it now tries each account once and moves to the next model. One exhausted account still hands the turn to the next account on the same model, and a provider with a single account keeps its usual retry budget (from upstream gajae #5874; the rest of that change was already covered by this fork's rotation).
- Picking a recent session on the launch card with the arrow keys needed the key held down in terminals that use the kitty keyboard protocol (Ghostty, kitty, WezTerm): the release event that follows every press was treated as "another key" and cancelled the pick. Release events are now ignored, so one tap of `↓`/`↑` moves one row and `Enter` opens the highlighted session.

### Changed

- The launch card shows the pet's own sprite (the same octopus as the composer pet) at three quarters size, 12 columns × 5 rows, instead of a separately drawn small octopus. The model line moves up beside the pet so no blank row opens under the tagline.

## [0.6.7] - 2026-09-28

### Added

- Launch card sessions open from the card: press `↓` in the empty composer to highlight a recent session, `↑`/`↓` to move, `Enter` to open it (`Esc` returns to typing), or click it. Until the first prompt SKC captures the mouse so the click reaches the card, then hands it back to the terminal; `startup.welcomeMouse` (Settings → Interaction → Clickable Launch Card) turns that off.
- `locate` tool: find code by describing what it does. Jev (TypeSafe) judges relevance while walking the tree: large folders are split and only plausible subfolders are entered, then candidate files are ranked from their outlines. Only folder paths, file names and declaration lines are sent (no bodies, comments, imports or literal values; initialisers are cut). Offered only when a TypeSafe key is stored; `locate.enabled` turns it off. The six best files are then compared in one question to settle their order. A local keyword score over each file's full text (read on this machine, never sent) is blended in. On 154 held-out commit questions from 8 public repositories (Python, TypeScript, Go, Rust), an answer file ranked first 51% of the time, in the top five 78% and in the top ten 86%, against 27%, 58% and 69% for keyword grep; a search returns about 5 KB. Block comments, docstrings, multi-line strings, trailing comments and string-literal lines are kept out of what is sent. See `docs/tools/locate.md`.
- Automatic model fallback. When the default model is blocked — no credentials, quota, auth or server errors — the session now continues on a model from another provider you are logged in to instead of stopping. The chain is the configured default (a single model or a `modelRoles` array), then `fallback.models`, then one model per other logged-in provider (the one you used most recently there, else the provider's curated default; up to three). A missing login is skipped before any request; failures during a turn retry `fallback.maxAttempts` times, rotate to the provider's next logged-in account, then move on, and the status line shows each switch. Automatic picks are never added under an `enabledModels` allow-list, for keyless local providers, for an explicit `--model`, or for subagent chains, and they are not written into the session's configured chain. Turn it off with `fallback.auto` (Settings → Model → Automatic Model Fallback).
- `/fallback` shows the chain the next prompt walks — where each model came from (`default`, `chain`, `added`, `auto`) and which is in use — and edits it: `/fallback add <model>`, `remove <n|model>`, `clear`, `auto on|off`. Added models are kept when you pick another default in `/model`.
- Settings → Providers → **Multi-Account Order** (`auth.credentialRankingMode`: `balanced` or `earliest-reset`) chooses which logged-in account of a provider a new session uses; it applies immediately. The existing `SKC_CREDENTIAL_RANKING_MODE` env var still overrides it per machine. Settings → Model also shows **Fallback Attempts per Model** (`fallback.maxAttempts`).

### Fixed

- Answers no longer drift into English after long tool work. The system prompt now always carries a reply-language rule (the language the user writes in, or the one they asked for, for the whole turn including the final report; English tool output, logs, skills and summaries never change it); `reasoningLanguage: english` only changes reasoning. When a message is clearly written in a non-Latin script (Korean, Japanese, Chinese, Russian, Arabic, Hebrew, Thai, Hindi, Greek), the turn starts with a one-line reminder naming that language. Code blocks, inline code, quotes and links are ignored when detecting it, so a pasted English log with one Korean word does not count. Compaction and handoff summaries now record the reply language, so it survives a context compaction.
- Typed decisions (Jev) kept failing with 401 in every session that was already open when the TypeSafe key was replaced, because a session reads stored credentials once at startup and kept sending the revoked key; routing then fell back to an uncalibrated model. On 401/403 the TypeSafe backend now reloads stored credentials and retries once if the key changed; an unchanged key is not retried.
- SDK background processes no longer live forever. A broker now stops after 30 minutes with no client connection, no request in flight and no live session host (the next client starts a fresh one; chat daemons now start one when the discovery file is missing). A session host stops once its ownership marker or worktree has been gone for three checks in a row. A broker or host run from TypeScript source kills itself as soon as its entry script disappears, so ejecting the drive that holds a checkout no longer leaves a process spinning at 100% CPU in Bun's fault handler on the unmapped native addon. Found after brokers and hosts left behind by SDK tests stayed up for two days and one pinned a core when the external drive disconnected.
- A missing-credential error no longer opens with "For MiniMax/GLM presets…" whatever provider was called. It names the provider that lacks credentials and its `/login <provider>` (or env var) first, then lists other ways to add a provider. Preset lists in these messages, `/provider`, and `skc setup provider` come from the bundled preset catalog instead of a hand-kept `minimax|minimax-cn|glm`, so `alibaba-token-plan` is no longer missing from them.

## [0.6.6] - 2026-09-28

### Added

- `ctrl+q` (`app.session.continue`) continues the most recent saved session in one keystroke, from the launch card or mid-session; it never resumes the live session into itself and refuses while a turn is running. The launch card marks that session with `›` and names the key next to `alt+r` for the full list. It is a Control chord on purpose: many macOS terminals turn Option into composed text, so Option shortcuts such as `alt+r` only work where the terminal sends Option as Meta.

### Changed

- Launch card redesign: the SAYKNOW CLI wordmark with a small version of the pet (8×4, drawn for the size) beside it, tagline and version under the wordmark, model and project/branch aligned in the same column (the place moves to its own row instead of being cut off). The release line and the recent-sessions heading are rule headers (`label ──── hints`) that divide the card, and the keys row uses accent keys with `·` separators.
- The composer's input rows sit on a background band (`userMessageBg`) with the rail, so the line being typed is distinct from the transcript.
- The launch screen is a compact card instead of the two-column ledger. The Sayknow pet — the same octopus sprite as the composer pet, drawn in half blocks so it needs no image protocol — sits beside four lines — version, tagline, model with reasoning level, and project path with branch and change counts — followed by one line after an update with the new version and its first note (pointing at `/changelog`), the three most recent sessions (with the key that opens the full list), and a single row of keys. Commits, preset, role models, MCP/skill/rule/LSP status, workflows, and the full keymap are no longer on it; they are one key or command away. The card stays within 76 columns on wide terminals and, when rows run short, drops the keys row first, then the release line, then the sessions. The pet is the one you keep beside the composer (`pet.mode`), or, with the pet off, blue on `blue-octopus` and red elsewhere. The intro has the pet sway its tentacles and lets color spread for about half a second; every fact is readable from the first frame, and `startup.skipLogoAnimation` still turns it off.

## [0.6.5] - 2026-09-26

### Added

- Three more bundled dark octopus themes, selectable from Settings or `/theme`: `ink-octopus` (warm graphite, paper text, one amber accent), `glow-octopus` (teal-black with bioluminescent green and a violet secondary), and `violet-octopus` (plum-dark with lavender and an apricot secondary).
- `alt+r` opens the resume picker (`app.session.resume` had no default key, so the picker was reachable only through `/resume` or the command palette). The launch screen's session heading names the key.
- Starred sessions. `/star` and `/unstar` mark the current session, and Ctrl+S stars or unstars the selected session in the resume picker (`alt+r`). Starred sessions (`★`) are listed first in the picker and the `/sessions` dashboard. Stars live in `~/.skc/agent/session-stars.json`, not in transcripts, and never change `--continue`, ID-prefix resolution, deletion, or retention. Adapted from upstream #5202 and #5545 (upstream stores stars as transcript header patches; this fork keeps them in a separate index so the transcript format and its bounded listing scan stay unchanged).
- `/fork` is back as a TUI command: pick an earlier prompt and continue from it in a new session. The original transcript is kept, and the selected prompt returns as an editable draft instead of being sent. It refuses to open for an unsaved session or while a response, compaction, or foreground command is running; a second Enter while the fork is in flight is ignored; a fork that fails before the new session exists leaves you in the old one, while one that fails after still moves you to the new session and says what failed. The prompt list fits the terminal height. Adapted from upstream #5515.
- `/rename` with no argument regenerates the session title from the conversation (the first message plus the latest five) instead of printing usage. A result that lands after a newer prompt or an explicit rename is discarded. `/rename <title>` is unchanged. Ported from upstream #5617.

### Changed

- The default dark theme is now `ink-octopus` (octopus ink: warm graphite, paper text, one amber accent) instead of `blue-octopus`, which was color-for-color identical to upstream's `blue-crab`. The light default stays `blue-octopus`, and an explicit `theme.dark` setting still wins.
- The launch screen is now a borderless workspace ledger instead of a boxed wordmark. The left column shows what the session is about to run with: workspace path, branch with staged/unstaged/untracked counts, the last three commits, model and provider, reasoning level, active preset, the model bound to each role agent (executor, planner, critic, architect), and tooling (MCP connected/total, skill count, loaded instruction files, LSP status). Git counts, commits, and instruction files are probed after first paint and fill in as they settle. The right column keeps What's New, recent sessions, workflows, and keys. Below 100 columns the two columns stack. The launch screen stays short at every viewport height: three recent sessions (listed first, and first after the ledger when stacked) and three release notes; the full list is one `alt+r` away. Every fact is on screen from the first frame; the sub-second intro only lets color spread top to bottom and never blocks input. `startup.skipLogoAnimation` still disables it.
- The transcript and composer drop their filled cards for rails. A user prompt sits on the terminal background behind an accent `▌` rail instead of a labelled bubble; replayed prompts get a dim rail and a `replay` tag. Tool output hangs off a single `│` rail under its header (`├` marks a section such as Output) instead of a closed box on a tinted fill; the rail color alone carries running, success, and error. The composer is the same `▌` rail on every input row, colored by session accent, thinking level, or shell/python mode, instead of a rounded box with a `>` prompt; shell mode shows `shell` on the rail.
- The status line sits on the bare terminal with ` · ` between segments. The new `dot` separator is the default for `statusLine.separator` and every built-in preset that used `slash`; `slash` and the powerline styles stay selectable, and powerline still paints its arrows from `statusLineBg`.

### Fixed

- A turn stopped by the repetition guard is no longer auto-retried. It carries no transport facts, so the session classified it as `unknown` and admitted a bounded retry that would re-trip the same loop and re-bill the full context. Ported from upstream #5627.
- The status-line usage segment shows only the active model's provider. It used to mix every cached usage report, so a Grok session could show leftover Claude 5h/7d windows, and with several Codex OAuth accounts the report order decided which account was shown. Codex now uses only the report that uniquely matches the OAuth account this session uses, and Grok's monthly credits are no longer drawn as a 7d window. Ported from upstream #5871 and the two status-line fixes before it.

### Performance

- `/resume` no longer reads and hashes both transcripts for every (legacy session, v2 session) pair while deciding which legacy sessions are already migrated. A migration receipt names exactly one source and one destination, so a receipt for a different pair is now rejected on those fields before any file I/O. Unrelated transcripts are read once by the listing instead of once more per receipt probe; upstream measured `/resume` in a 589-session directory dropping from 10.4–12.3s to 6.2–7.2s. Ported from upstream #5856 (the `/model` half of that change targets code this fork does not have).

## [0.6.2] - 2026-09-24

### Fixed

- `/model` list search now matches vendor-style version punctuation. Typing `opus 5.5` (or just `5.5`) in the ALL or provider tab returned "No matching models" even though `anthropic/claude-opus-5-5` was in the list, because those tabs fuzzy-matched only `${id} ${provider}` and `5.5` cannot be a subsequence of `5-5`. The ALL/provider tabs now use the same punctuation-insensitive pipeline as the CANONICAL tab (id + provider + display name, alpha-token and compact-substring prefilters, fuzzy only for ranking/typo rescue), so `opus 5.5`, `5.5`, `opus55` and `opus-5-5` all land on Opus 5.5.

## [0.6.1] - 2026-09-24

### Added

- New built-in model profile `claude-opus-5-5` (`/model` → CLAUDE group, or `skc --mpreset claude-opus-5-5`). Opus 5.5 was bundled in the catalog in 0.6.0 but no preset referenced it, so it only appeared in the model list, never in the preset landing view. The preset is additive and tuned to Opus 5.5's own envelope rather than copied from `claude-opus`: it costs less than Opus 5 ($4/$20 vs $5/$25) at the same 1M context and 128K output and accepts the `max` adaptive level, so `architect` runs at `max` and `planner` at `medium` instead of the Opus 5 preset's `xhigh`/`low`, while `executor` stays on `claude-sonnet-5` so mechanical work does not pay Opus rates.

### Changed

- After an Anthropic login, the automatically recommended preset is now `claude-opus-5-5` instead of `claude-opus` — newer generation, cheaper per token, same context window. `claude-opus` is unchanged and still selectable for the Opus 5 cost/effort shape. The provider's descriptor default remains `claude-sonnet-4-6`; no model default was promoted to an Opus.

## [0.6.0] - 2026-09-24

### Added

- The 13 bundled UI skills are now part of the typed decision instead of 20 hand-written regexes. Measured recall of the pattern table on real Korean prompts was 5/8; a prompt like "이 부분 손보기 전에 어떻게 갈지부터 같이 정하고 넘어가자" matched nothing and the skill never activated. The picked skill still arrives as the same hidden `developer` reminder, now labelled `semantic match` when the model answered and `matched` when a pattern did.
- Workflow routing and UI skill selection are **one** decision call, not two. The triage asks both questions in a single request (`questions: ["workflow", "uiSkill"]`), and a prompt the pattern table already answered drops that question from the request instead of paying for it — so adding UI routing cost zero extra round trips.
- The skill keyword table now fills itself. Every answered routing decision mines ordered two-stem shingles from the prompt into `~/.skc/agent/learned-skill-keywords.json`. A shingle is promoted to a real keyword after 2 independent prompts when the backend reports calibrated confidence ≥ 0.9, or 3 when it only ranks; a single contradicting answer blocks that shingle permanently, so a coincidence cannot become a rule. Learned entries carry strictly negative priority — a hand-written keyword always wins — and a promoted pattern answers for free on the next matching prompt. `decisions.keywordLearning: false` turns the store off; `SKC_LEARNED_KEYWORDS_PATH` relocates it.
- Routing and learning work in whatever language the prompt is written in. Mining uses the platform Unicode segmenter, so Chinese, Japanese and Thai prompts with no spaces come apart into words (Han runs the ICU dictionary misses fall back to character bigrams; hiragana-only tokens are dropped as grammar); non-ASCII alphabets are kept instead of discarded, and a learned stem gets a Unicode word boundary in spaced scripts and a bare substring match in unspaced ones. The length floor that skips the model on "ok thanks" is measured in signal rather than code units, so a six-character Chinese request is no longer thrown away. Measured against the hosted `jev` backend: 40/40 across ko, en, zh, ja, es and ru, and a ralplan phrasing repeated twice in Chinese, Japanese or Russian promotes a keyword that fires on an unseen sentence in that language.
- The Codex host gets the same router. `skc codex-native-hook` ran the hand-written keyword table and nothing else: the semantic stage had a parameter waiting for it since it shipped, and learned keywords were never loaded there, so a phrasing learned in a CLI session did nothing under Codex. The hook now runs all three stages — hand-written keywords, learned keywords, then one typed decision for whatever those missed — on the same backend chain (TypeSafe key, else a running local runtime, else the small model of the provider you are logged into) and feeds the answer back into the learned table. Because the hook is a fresh process per prompt, credentials and the model registry are opened only on a prompt the tables did not fully answer and closed before it exits; a prompt they did answer still costs the same ~0.3s it did before. Measured through the real hook subprocess: a Chinese ralplan phrasing routed by the model on the first prompt fired from the learned table on the next one.

### Changed

- Typed decisions (`decisions.enabled`) are now **on by default**. The keyword stage of workflow routing still runs first and free; the model stage only spends a small-model call on turns the table did not answer. Set `decisions.enabled: false` to route on the keyword table alone.
- The small-model fallback now ranks the **provider you are chatting with** first. Measured on a registry with Anthropic, Codex and Z.ai keys: price order put four free `zai/glm-*` reasoning tiers ahead of `claude-haiku-4-5`, and the first took 8.9s — past the 8s service deadline, so the answer was nothing. Haiku next to Opus, mini next to GPT is also the model you would have picked by hand.
- The routing decision now goes through the session's own `streamFn` instead of a bare `completeSimple`, so it gets the same proxy, credential-invalidation and retry wrapping as the turn, and a host that injects a transport intercepts it. Hosts opt sessions in with `AgentSessionConfig.semanticWorkflowRouting` (`createAgentSession` does); a bare `AgentSession` never routes, so scripted transports are not consumed by a call they did not script. While the decision is in flight the session reports `isStreaming`, so a second `prompt()` queues or rejects as it would mid-turn, and `abort()` cancels the decision.
- `task.modelRouting.enabled` now defaults to **true**. The tier lists it reads are empty until you set them, so nothing changes for anyone who has not configured them — but shipping it off meant a user who *had* configured tiers still got no routing, which made the whole feature dead code.

### Fixed

- The small-model fallback answered **nothing** on any registry with an Anthropic key: the cheapest qualifying entry, `claude-3-haiku-20240307`, is retired and returns 404, and the backend logged it as "model did not emit the forced tool call" and gave up. The three retired Claude 3.x ids are now dropped from the catalog *and* from stale on-disk cache rows, the backend logs the real status, and a candidate that errors or blows a 3.5s attempt budget is skipped for the next one and remembered for ten minutes so the stall is paid once, not per prompt.
- A local runtime contributes **one** candidate — the smallest chat model — and embedding models (`nomic-embed-text`) are no longer offered a chat call. Measured with Ollama: five local models ranked ahead of every hosted one, each timed out on cold start, and the hosted model was never reached before the deadline.
- A decision request whose caller had already aborted — measured: `abort()` landing during the previous backend's credential lookup — ran a full attempt budget of silence, because an abort listener added to a signal that has already fired never runs. Every backend now checks the signal after each await.

## [0.5.26] - 2026-09-23
### Added

- `/model` role rows now open a second level so a model can be assigned to a *detailed use* rather than only to a whole role. `planner`/`architect` offer backend architecture and frontend design, `executor` offers implementation and testing, `critic` offers review; `default` has none and still assigns in one keystroke. The two bulk rows deliberately stay canonical-only — an action that also rewrote five detailed-use overrides could not be undone from the same menu. Assignments persist to the new `task.modelRouting.specialtyModels` record, whose keys are allowlisted to those five ids. Saving one while `task.modelRouting.enabled` is off persists it and says so instead of silently enabling a feature you did not ask for. First-level rows are now stable descriptors rather than positional index arithmetic, which is what previously made every added row a chance to assign a model to the wrong role.
- Subagent model routing now runs **one classification per child task** instead of one per `task` call. A batch shares an agent but not a workload, so an implementation slice and a test slice in the same call no longer have to share a single verdict. Each child dispatches its own ordered chain — detailed-use model, then tier model, then the role's configured chain — so a detailed-use model that cannot authenticate still falls through to something the role can actually run. A high-risk assignment skips the detailed-use axis entirely, because a lateral swap can move sideways into something weaker.
- Receipts and progress now carry what the router **requested** separately from what the spawn ran on. Because the dispatched value is a fallback chain, conflating the two would let a receipt claim a detailed-use model was used when the chain actually fell through to the baseline. When the decision backend is an ordinary LLM it returns no probabilities at all, so the record carries an ordinal clarity score and `calibrated: false` rather than a fabricated confidence.
- The `task` tool accepts `.specialty` per task. Declaring the kind of work is the deterministic path to a detailed-use model: no classifier runs, `task.modelRouting.enabled` is not consulted, and no confidence bar applies — if the user assigned a model to that specialty under `/model`, the child runs on it and leaves it only on a transport error (429, 5xx, auth, quota), when the child session's fallback chain advances to the role baseline composed behind it. A declared specialty ignores the menu's role grouping on purpose: the setting is one flat map, and a frontend build delegated to `executor` should get the frontend model. Receipts mark these `declared: true` so they cannot be mistaken for a classifier verdict. Auto-detection from assignment text is unchanged and still opt-in.

### Fixed

- Model-selector suites that assert UI copy now pin the locale — and restore it. They previously inherited whatever `language` the developer had configured, because a sibling suite restores the real agent directory and reloads real settings, and one suite pinned Korean without putting it back — so whether they passed depended on test file ordering.
- The first-level `/model` role rows (`Set as EXECUTOR (Executor)`) were hardcoded English inside an otherwise localized menu. They now go through i18n in all seven locales; the redundant `(Name)` suffix is dropped where the locale does not need it, and the role tag stays verbatim because it is the same identifier receipts and `/model` arguments use.
- Login, `--list-models`, `/model`, and `/model provider/id` now refresh provider catalogs online so newly published Kimi/Grok (and other OpenAI-compatible) ids appear without waiting for a bundled `models.json` regen or a 2h cache TTL.

## [0.5.22] - 2026-09-19

### Added

- TypeSafe (hosted System One `jev`) as a typed-decision backend. Add the key with `TYPESAFE_API_KEY=<key> skc setup typesafe`; it is verified against the live API before being stored, because the decision service fails open and an unverified bad key would be swallowed silently forever. Removing it (`--remove`) falls back to your logged-in model. The key is read from the environment, never a flag — this repo already refuses raw `--api-key` values because they leak into shell history and the process list.
- Decision backends now resolve in order: TypeSafe when a key exists (the only backend that returns calibrated probabilities), otherwise the model you are already logged into. TypeSafe is deliberately **not** registered in the chat-provider registry: it has no stream, no messages and no text output, so giving it a `Model` shape would put a non-chat endpoint in the model picker.
- Typed decisions (`decisions.enabled`, default off): a small, reusable service that asks the model you are already logged into a typed question and gets back a value your code can branch on. Type safety comes from a forced tool call with enum-constrained fields, so an option outside the declared set cannot reach the caller. No extra vendor, no extra key.
- Workflow-skill routing now has a semantic second stage. The literal keyword table stays first and free; the model is consulted only when it matches nothing. Measured over 23 prompts × 3 runs against `claude-opus-5`: keyword-only **0/27 in Korean** (43% overall), hybrid **69/69 (100%)** with zero false activations on the 18 negative cases, p50 1.46s. Reproduce with `bun scripts/eval-skill-routing.ts --repeat 3`.

### Fixed

- `NativeRuntimeCompatibilityError` now lists only the causes that actually fired and names the file the process loaded `@sayknow-cli/natives` from. A pure version mismatch used to read "required workflow arbitration methods are **available**", which described a healthy runtime while refusing to start every session and extension.
- `dev:link` / `dev:doctor` fail on (and `dev:link` removes) nested installs under `packages/<pkg>/node_modules` that shadow a workspace package, and verify that `@sayknow-cli/natives` resolves to the same version as the `coding-agent` runtime that loads it. A published `@sayknow-cli/natives` copy left inside `packages/coding-agent/node_modules` wins resolution over the workspace link and breaks every SDK session.
- `dev:doctor` accepts this checkout's bun-linked `bin/skc.js` wrapper — the one `install:dev` itself creates — instead of reporting it as drift, but only when the wrapper is byte-identical to the expected workspace wrapper and `@sayknow-cli/coding-agent/cli` resolves back to this checkout's `src/cli.ts`.

## [0.5.21] - 2026-09-17

### Changed

- `skc auth-gateway` (`serve`, `status`, `check`) now falls back to the local SQLite credential store when no broker is configured, matching `discoverAuthStorage()` precedence. A configured broker still wins and never degrades to local credentials. Single-machine users no longer have to run `skc auth-broker serve` alongside the gateway.
- `skc auth-gateway status --json` reports `source` (`broker`/`local`), `dbPath`, and `credentialCount` in both modes; `ready` now requires a bearer token **and** at least one credential (`reason`: `token_missing`, `no_credentials`, `broker_unavailable`, `local_store_unavailable`).

## [0.5.20] - 2026-09-17

### Fixed

- Widen npm post-publish visibility wait from ~6 minutes to ~15 minutes. `coding-agent` tarball CDN lag timed out 0.5.14–0.5.19 before the root `sayknow-cli` package could publish.

## [0.5.19] - 2026-09-16

### Fixed

- Pin UI-skill hook tests to a unique `session_id` so CI's `SKC_SESSION_ID` cannot stale-skip ralplan activation and drop workflow context from "consensus plan … animation".

## [0.5.18] - 2026-09-16

### Fixed

- Isolate `UserPromptSubmit` hook tests with an explicit `cwd`/`stateDir` so Linux CI cannot resolve a repo-root ralplan session and skip seeding workflow state for "consensus plan … animation".

## [0.5.17] - 2026-09-16

### Fixed

- Compute the bundled UI-skill directive before workflow-state lookups in `UserPromptSubmit`, and isolate each lookup so a Linux CI recovery/activation failure cannot return empty context for `animate` / `ralplan` routing.

## [0.5.16] - 2026-09-16

### Fixed

- Native skill hooks never throw out of `UserPromptSubmit` / `Stop`. A failed install-root or state lookup returns empty context instead of aborting the turn, which is what collapsed the bundled UI-skill directive in Linux CI.

## [0.5.15] - 2026-09-16

### Fixed

- Native `UserPromptSubmit` UI-skill routing no longer lets a failed install-root lookup swallow the bundled skill directive. Candidate `SKILL.md` probes are best-effort, and hook tests isolate `home` so a runner's `~/.agents/skills` cannot pollute CI.

## [0.5.14] - 2026-09-16

### Added

- Bundled frontend UI/UX craft skills so SKC sessions can invoke them without a separate user install: Emil Kowalski's web craft set (`emil-design-eng`, `animate`, `review-animations`, `improve-animations`, `find-animation-opportunities`, `pick-ui-library`, `prototype`, `mobile-native`, `animation-vocabulary`, `apple-design`, `ask-sonner`) and Appllama's native mobile build bar (`appllama-app-design-skill`). These are not public workflow skills; the four workflows remain `deep-interview`, `ralplan`, `ultragoal`, and `team`. `appllama-usage` is deliberately excluded because it only drives the paid Appllama MCP, which SKC does not ship. Each skill's companion reference files are inlined as appendices by `scripts/build-ui-skill-bundle.ts`, since only `SKILL.md` is compiled into the binary and a bundled skill's `baseDir` is a virtual path.
- The native `UserPromptSubmit` hook routes frontend UI/UX prompts to the matching bundled UI skill automatically, in English and Korean, so the agent loads `animate`, `review-animations`, `pick-ui-library`, `mobile-native`, `appllama-app-design-skill`, `ask-sonner`, or the `emil-design-eng` baseline without the user naming a skill. Detection is additive to workflow-keyword activation, seeds no workflow mode state, and stays silent for non-frontend prompts and for SKC's own terminal-only UI work.
- Transition-shaped prompts route to the `transitions-dev` skill ([transitions.dev](https://github.com/Jakubantalik/transitions.dev)). When it is absent the agent installs it itself with upstream's own non-interactive command (`-a universal`, landing in `<project>/.agents/skills/`, a root SKC loads) through the `bash` tool, so the user never types an install command; when present it is loaded directly. The collection is deliberately **not** vendored: upstream licenses only its CLI and Refine tooling under MIT, while the transitions carry a clause forbidding repackaging or publishing the collection — which is what bundling into the SKC binary would do. Installing into the user's own project is explicitly permitted.
- `skc setup ui-skills` installs the routed-but-unbundled frontend skills into the current project (`<project>/.agents/skills/`, a root SKC's agents provider loads), with `--check` to audit and `--force` to reinstall. It runs upstream's own publisher CLI and verifies the payload landed, so a silent installer failure is reported instead of being treated as success.
- Animated-React-component prompts route to a new bundled `react-bits` skill covering the [React Bits](https://reactbits.dev) registry: when to reach for it, the per-component `npx shadcn@latest add @react-bits/<Component>-<Variant>` install, the `components.json` precondition that otherwise hangs a non-interactive run, post-install duties (dependency weight, reduced-motion guards), and a catalog of all 169 component names. The skill is SKC-authored guidance plus factual metadata — React Bits ships no agent skill of its own, and its MIT + Commons Clause license forbids redistributing the components, so no component source is bundled.

### Fixed

- Runtime skill discovery ranks project `.skc/skills` ahead of the user-home catalog before applying the result limit, so a populated `~/.skc/skills` cannot hide a project skill (ported from upstream v0.16.5 skill-convention budget ranking).
- Session-import URL redaction no longer caps the scheme at 16 characters. The scheme-character run is boundary-anchored so long and digit-prefixed credential URLs still redact without quadratic scanning (ported from upstream #5402).

## [0.5.13] - 2026-09-15
### Fixed

- Session-import's cross-process idempotency test no longer depends on Bun child stdout surviving a contended file lock. The child writes its result to a file as well as stdout, so a silent empty pipe on Linux CI cannot fail a successful import.


## [0.5.12] - 2026-09-15
### Added

- `skc ultragoal succession offer|adopt|status` gives an approved Ultragoal an explicit, audited path from the repository it was planned in to the repository its implementation belongs to (ported from upstream #5353). The source run fences the selected unfinished goals immediately; the target adopts a fresh pending plan with verbatim brief/objectives and unresolved obligations as provenance, not inherited completion authority.
- Custom OpenAI-compatible providers in `models.yml` auto-populate `/model` from their live `/v1/models` catalog without a manual `discovery:` block, and auto-classify each discovered model's wire API family (ported from upstream #5187). Explicit `discovery` config and the local `openaiCompat` proxy lane are unchanged.

### Fixed

- Session import redaction now bounds the URL-credential scheme to 16 characters so large credential-free transcripts scan in linear time instead of quadratic (ported from upstream #5346). Markdown-wrapped `https://user:pass@host` credentials remain redacted.
- File-lock acquisition timeouts are a typed `FileLockAcquireError` with the lock path, retry count, and holder, instead of an untyped string. Empty `.lock` directories left by a crash between `mkdir` and writing `info` are reclaimable by GC (the SKC-shaped subset of upstream #5378/#5381; this tree has no `.lock.pending.<pid>.<uuid>` staging).
- `writeGuardedJsonAtomic` honors `lockHeld`, so callers already inside `withWorkflowStateLock` (succession offer/adopt, start/checkpoint) no longer self-deadlock.
- Under tmux, a successful sixel DA1 no longer turns INLINE transcript images back on. Ghostty answers that query with ";4" even though it never paints sixel, so every screenshot was smuggled through DCS passthrough onto the outer image plane and stacked over the chat. The probe now enables overlay sixel (the pet) only; inline sixel stays off unless tmux itself owns `terminal-features=sixel`.


## [0.5.11] - 2026-09-10

### Fixed

- Telegram tool activity and reasoning summaries flow again. The native notifications server (`crates/skc-notifications`) still admitted only the legacy `tool_activity_v1` token while the daemon and SDK host negotiated `tool_activity_v2`, so every tool-activity and reasoning-summary frame was silently dropped. Ported the upstream protocol constants: v2 is canonical, v1 stays receive-only for legacy clients.
- `bisect` recognizes git 2.55's quoted convergence line (`<sha> is the first 'bad' commit`). On newer git every bisect ran to the step limit and reported no conclusion.
- `/resume` with an explicit `--session-dir` no longer fails closed: the interactive selector called the managed-only candidate preparation unconditionally. It now lists through the read-only picker inventory, uses strict adoption only for managed destinations, and tags switches with the selector resume origin.
- Model registry: `getAvailable()` is memoized (keyed on disabled providers and credential env, invalidated on auth-generation changes and catalog rebuilds), provider-discovery 401/403 errors name the provider and the `providers.<id>.apiKey` / `apiKeyEnv` surface through a redacted URL, and the resolver forwards the session id so parent-session canonical stickiness reaches bare subagent overrides.
- Thinking/effort selector awaits the session's control-level change and surfaces errors instead of closing optimistically. Command palette hints use the configured key display strings.
- Status line custom editor caught up with upstream: usage-mode row, stable description-area height, parent preview refresh on edit and cancel, and `usage` merged into segment options.
- Hidden `__gateway` telegram subcommand imports `@sayknow-cli/telegram-remote` by package name instead of a cross-package relative path that does not exist in published installs.
- Deep-interview skill: ported the "Per-question advisory fanout lanes" subsection that the v0.5.0 sync missed.
- Stdio RPC client reports the child's exit code and stderr when the child exits before `ready`, instead of a misleading JSONL parse error.
- `ask` tool caught up with the SDK contract: the parameter schema is stage-gated for deep interviews (topology vs post-topology vs ordinary asks), and SDK-routed asks consume the typed `awaitAnswerRequest` receipt and settlement (commit / resolve-without-commit / invalid) instead of only the legacy `awaitAnswer` path, so remote answers fire at invocation time.
- Model profile activation raises typed `UnknownModelProfileError` / registry errors, so an SDK child that fails profile activation reports `code` and `details` through readiness and `BrokerResponse` instead of a bare `spawn_failed`.
- SDK host shutdown awaits the native notifications server's `stopAndWait()`; a failing stop is no longer recorded as a successful `hostStopped` during rollback.
- `mupdf` compiled-binary test and the Python SDK real-session tests run against whichever native addon variant CI built.

### CI

- Main CI is green again for the first time since the v0.11.6 sync. The `runtime-check` shard now downloads the native addon artifact, the planner (`scripts/ci-dev-affected.ts`) was rebuilt on the upstream v0.12.0 model with the fork's deltas (including the isolated production SDK host shard), the install smoke Dockerfile publishes the platform native packages, and roughly one hundred stale test contracts carried over from the v0.11.6/v0.12.0 syncs (rebrand strings, retired `--mode rpc`, catalog growth, default theme, golden HMAC domains) were realigned to the fork's intended behavior without removing or skipping tests.

## [0.5.10] - 2026-09-10

### Added

- Added built-in `grok-46-{eco,medium,pro}` model profiles for official `xai/grok-4.6` (500K context, reasoning effort through `xhigh`). xAI provider recommendation now defaults to `grok-46-medium`, web search defaults to `grok-4.6`, and the Grok CLI vendor catalog registers the model with the documented effort cap.

## [0.5.9] - 2026-09-10

### Fixed

- Fixed published-install startup crash from the 0.5.8 PDF wasm embed. The asset was imported from `../../../../node_modules/mupdf/dist/mupdf-wasm.wasm`, which only exists in the monorepo checkout — after `bun install -g` / `skc update` the same relative path resolved outside the package and aborted before the TUI opened. The wasm is now vendored under `packages/coding-agent/vendor/mupdf/` and imported package-locally so source installs and compiled binaries both resolve it.

## [0.5.7] - 2026-09-10

### Added

- Added opt-in `reasoningLanguage: english`. Model reasoning quality on technical work is generally better in English, but that previously meant answering in English too. With the setting on, the system prompt gains a `<reasoning-language>` block asking the agent to reason in English while keeping user-facing answers in the language the user used; correctness, safety, and communication requirements are explicitly unchanged. The default `off` adds nothing to the prompt.
- Added opt-in `compaction.adaptive.*` settings — `enabled`, `baseThresholdPercent`, `aggression`, `turnWindow`, and `minThresholdPercent` — and wired a per-session call-rate tracker into the auto-compaction threshold decision. Adaptive mode is disabled by default and the existing fixed `compaction.thresholdTokens` / `compaction.thresholdPercent` precedence is preserved. `getGroup("compaction")` flattens dotted keys, so the nested options object is assembled explicitly at the decision site rather than inferred, and a completed compaction resets the tracker in exactly one place.

### Fixed

- Restored PDF conversion in standalone binaries (ported from upstream #5433). Compiled releases kept mupdf `--external`, but compiled-Bun module resolution cannot satisfy markit's bare `import("mupdf")`, and mupdf's Emscripten loader cannot find `mupdf-wasm.wasm` inside the bunfs — so every standalone PDF read fell back to raw bytes behind a generic "PDF support requires 'mupdf'" note while the real cause was discarded. mupdf is now bundled: the wasm is embedded via `with { type: "file" }` and routed to the loader through a `locateFile` hook seeded before the first mupdf import, markit-ai's bundler-hostile `require("mupdf")` image-render call is patched to a dynamic import (`patches/markit-ai@0.5.3.patch`), and conversion failures re-run the import so diagnostics carry the actual error. The fetch tool also accepts any non-empty markit conversion instead of discarding short documents (e.g. the 14-character W3C dummy.pdf) into a raw-bytes fallback.

## [0.5.4] - 2026-08-28

Sayknow-CLI descends from an upstream MIT agent harness; see [`NOTICE.md`](../../NOTICE.md).
This file tracks the **fork's own releases**; upstream's full feature history lives
in that project. Each release notes the upstream version it is built on.


## [0.5.3] - 2026-08-28

### Added

- Added zero-configuration oMLX and loopback-safe SGLang discovery through the shared OpenAI-compatible registry, including reviewed oMLX model profiles, thinking-effort preservation, schemas, and local-provider tests.
- Added explicit-file `/import-session` support for Codex rollout JSONL, Claude Code JSONL, and claude.ai exports with bounded redacted context, quarantined unmappable records, durable provenance, workspace-scoped idempotent native publication, and ACP isolation for path-bearing import, export, and move commands.
### Fixed

- Imported-session targets activate only through an idle-only session transition; a response or turn that wins the activation race leaves the reused or newly published target intact for later resume instead of interrupting active work.

- LSP, DAP, and stdio MCP protocol writes now serialize complete write/flush transactions, await sink backpressure, propagate peer-close failures, and terminalize stale transports on fatal writes or stdout EOF instead of leaving delayed unhandled EPIPE errors or timeout-bound pending requests.
- Managed sessions now sample transcript size proactively only through a retained exact-file authority, treat unavailable sampling as unknown, and recover an authority-bound `content_too_large` append by atomically rewriting the exact live entry set; failed rewrites latch persistence and roll back volatile branch mutation before later appends.
- Explicit empty tool selections such as `--no-tools` now remain authoritative across goal/workflow restoration, session branching, and plan-mode transitions instead of silently reactivating built-in tools.
- `config set` and `config reset` now report success only after durable persistence; atomic YAML writes retain their original resolved target and fail closed on symlink or target-identity retargeting.
- `skc --worktree` now installs Bun, npm, or pnpm dependencies from the worktree's own matching lockfile instead of linking a package checkout to the source tree's `node_modules`; nested package roots keep their cwd, legacy owned links are migrated, unrelated links are refused, and repeated launches reuse the local install location.
- Release publication now emits Sayknow-owned SHA-256 manifests, and standalone installers plus `skc update` verify the selected platform binary before replacing an installation; missing or mismatched integrity metadata and concurrent installers fail closed.

### Changed

- The command palette now exposes availability-gated follow-up, queue editing, immediate-send, and transcript-turn actions; their default keybindings remain unchanged, while user remaps dispatch through the shared action registry.
- Korean and emoji escapes in `ask` question text and option labels now recover as display-only content while ids and workflow metadata remain fail-closed.
- The todo HUD can be expanded from its action/keybinding, startup can skip the logo sweep, and provider or MCP OAuth URLs copy only through an explicit remappable action.
- **Upstream independence.** Retired the upstream sync/regeneration pipeline
  (`rebrand/` layer plus the generation scripts); this tree is now the single
  source of truth and upstream fixes are ported by cherry-pick only. See
  `docs/FORK_MAINTENANCE.md`.
- `bun run release` now enforces the fork policy end to end: runs from the
  `sayknow-fork` branch, tags `sayknow-vX.Y.Z`, checks monotonicity against the
  fork tag series only, refuses same-version plain `v` tags on origin, and the
  release attaches both release-evidence JSONs for the daily public-sync live
  check.
- Scrubbed upstream brand references from public docs, the embedded docs
  index, and test fixtures (also fixing two fixture assertions the original
  rename had broken). MIT attribution remains in `LICENSE` and `NOTICE.md`.

## [0.5.2] — 2026-08-14

Built on upstream **v0.12.0**.

### Fixed (unattended workflow gates were unanswerable through the control plane)

`UnattendedSessionControlPlane.emitGate` opened gates without a broker
continuation, so every gate it emitted was quarantined as
`opened_without_continuation` and could never be answered; its `advance` hook
also settled the waiter early, violating the broker's post-advance liveness
check, and accepted gates then failed terminalization for lack of a proof. The
control plane now registers a live continuation, settles waiters in
`completeAccepted` (mirroring the session-side emitter), and declares the
designed `not_published` terminal proof. The ask tool regained the fork's gate
semantics on top of that: a negotiated unattended emitter wins over an attended
UI, clarification answers surface the user's question instead of aborting as a
cancel, multi-select keeps its empty-"Next" semantics through the gate schema,
and gate metadata carries the Next/Done navigation label again.

### Fixed (ask wire schema: deep-interview intent branches and gate addressing)

The deep-interview intent contract is enforced **on the wire** again: ask's
`deepInterview` metadata is a union of three mutually exclusive strict branches
(ordinary round / Round-0 `intent_contract` locked to `component:
"review-topology"` / post-Round-0 `intent_review` with `round >= 1`), so a
provider that only sees the JSON schema cannot combine a manifest lock with a
reduction review or attach either to the wrong round. Questions also regained
the `workflowGate` stage/kind override for addressing non-deep-interview gates,
and such overridden questions are excluded from the interview recorder.

### Fixed (`SKC_PY` / `PI_PY` / `PI_JS` eval backend selection was ignored)

`resolveEvalBackends` existed but the eval tool never called it: backend
allowance was read from settings only, so `SKC_PY=js` still spawned the Python
kernel. The tool now resolves allowance through the documented precedence
(`SKC_PY`, then legacy `PI_PY`/`PI_JS`, then `eval.py`/`eval.js` settings).

### Fixed (stale model discovery result could overwrite a fresher one)

Overlapping `refreshProvider` calls for the same provider raced without any
ordering guard: whichever fetch *completed* last published its discovery state
and model list, so a slow stale response could erase the models a fresher
refresh had just delivered. Discovery now carries a monotonic per-provider
sequence and only the newest-started refresh may publish state or contribute
models.

### Fixed (post-merge repair: type-check and test contracts realigned)

The upstream merges left the workspace `check` red for several releases: test
files frozen at fork v0.4.7 kept exercising APIs their source had since dropped
(session-sticky canonical model resolution, `getSelectorSuppressionStatus`,
`refreshPresetProfiles`, the pre-broker in-process `AcpAgent`, the fork-era
bridge-client `WorkflowGate` surface). Stale suites superseded by current
coverage were removed, the survivors were realigned to the shipped APIs, the
form-elicitation bridge kept its only coverage via a ported focused suite, the
`node-pty` dev dependency the merge dropped from `@sayknow-cli/tui` is restored,
and the extracted model helper modules (`config/model-auth`,
`config/model-bindings-applier`, `config/model-discovery-manager`) are now
explicitly unexported, matching the documented package surface.

### Fixed (todo_write truncation and retry loops)

Structurally complete JSON tool calls now execute even when a Responses provider
hits its output-token limit before emitting the final item event. Invalid todo
payloads retry at most once, while transport failures and repeated errors fail
open so the requested work continues without visible todo tracking.

### Fixed (v0.5.0 upstream merge reverted the fork's tmux graphics support)

The v0.12.0 upstream merge overwrote `packages/tui/src/tui.ts` and silently
dropped three fork-only behaviors, which is why the pet was unavailable in every
tmux session and `packages/tui/test/sixel-probe.test.ts` shipped with three
failing tests:

- the capability probe refused to run under any multiplexer, so
  `isSixelMultiplexerEnabled()` became dead code
- the sixel probe was no longer wrapped in tmux's DCS passthrough envelope, so
  tmux answered for a client it knows nothing about
- the `CSI 16 t` cell-size query lost its passthrough wrapper (the v0.4.6 fix),
  so tmux reported a cell size the outer terminal never uses

All three are restored, with the probe deadline back at 600 ms under tmux to
cover the passthrough round trip.

### Fixed (transcript images stacked over the text under tmux)

Enabling the sixel probe under tmux also switched INLINE graphics on, and the
inline path wrapped every raster in the DCS passthrough envelope. Passthrough
writes pixels straight into the OUTER terminal's image plane at its *physical*
cursor: tmux neither positions that cursor for the pane nor records the pixels,
so tool-result screenshots landed in the wrong row and survived every repaint —
each render stacked another copy over the transcript.

Inline placements now follow the same ownership rule the pet already used:

- tmux advertising the `sixel` terminal-feature (which the SKC tmux profile sets
  automatically) parses the raster into its own screen model, so the raster is
  written raw and scroll / erase / resize move the image with its text.
- Without that feature the inline render returns the `[image/png …]` placeholder
  instead. An image welded to the outer terminal's physical cursor for the rest
  of the session is worse than no image.
- Absolutely positioned overlays (the pet) are unaffected: they carry their own
  coordinates through the envelope and remain the only passthrough user.

### Added (Sayknow Pet under tmux on kitty-protocol terminals)

Ghostty, Kitty and WezTerm implement kitty graphics and no sixel at all, so the
sixel probe alone left them with no pet inside tmux. SKC now also forwards a
kitty capability query (`a=q`) through the passthrough envelope. tmux cannot
answer it on the terminal's behalf — it does not implement the protocol — so an
`OK` coming back is genuine end-to-end evidence, unlike tmux's compile-time DA1
sixel claim.

- A successful query enables a dedicated **overlay** channel
  (`setTmuxOverlayImageProtocol`) rather than inline image rendering: absolutely
  positioned art can carry its own cursor addressing through the envelope, while
  inline placements would land at tmux's stale physical cursor.
- Overlay payloads now carry the pane origin (`#{pane_top}`, `#{pane_left}`, and
  top status lines), so a split window or a top status bar no longer draws the
  pet in the wrong place. This also fixes the pre-existing sixel-fallback path.
- `allow-passthrough` is requested pane-locally at startup, so a tmux pane the
  user created by hand works without manual configuration.
- Kill switch: `SKC_KITTY_MULTIPLEXER=0`.
- The tmux-specific unavailable warning no longer tells users to leave the
  multiplexer or to force sixel; it names the actual requirement.

Verified end to end on Ghostty 1.3.1 + tmux 3.6b: pane passthrough is enabled
automatically, the probe reports `ImageProtocol.Kitty`, and the outer terminal's
real cell metrics (16x34) replace the 9x18 default.

## [0.5.1] — 2026-07-29

Built on upstream **v0.12.0**.

### Fixed (Sayknow Pet still left sixel residue under tmux)

0.5.0 gave tmux ownership of the pet's sixel, which is the real fix — but it only
takes effect for a client that attaches *after* the feature is set, because tmux
computes client features at attach time. Every already-attached client kept
falling back to DCS passthrough, and that fallback still erased at tmux level
while its pixels lived in the outer terminal. So the residue persisted for
exactly the people who already had a session open.

- **The erase now rides the same envelope as the draw.** When the frame goes out
  through passthrough, the erase does too, reaching the terminal that actually
  holds the image; the absolute coordinates match because the draw used the same
  ones. When tmux owns the sixel, the erase stays at tmux level as before.
- **`terminal-features` is set with the correct scope.** It is a *server* option,
  so the previous `set-option -aq -t <target>` silently ignored the target. Now
  `set-option -saq`.
- Added a regression test that pins the multiplexer environment and asserts draw
  and erase share one envelope. The pet suite previously inherited whatever
  terminal the developer ran it in, so it passed on CI and failed inside tmux;
  the environment is now pinned per test.

## [0.5.0] — 2026-07-28

Built on upstream **v0.12.0** (previous fork release tracked v0.11.6).

### Security (inherited from upstream v0.12.0)

Every path below trusted the caller's `cwd/.env`, so **opening a hostile repository
was enough** to trigger it. All now resolve through the non-project resolver
(launching shell plus SKC/user-owned files); shell and user configuration are
unchanged.

- **Provider base URLs** — `<PROVIDER>_BASE_URL` is derived generically, so a planted
  `.env` could redirect authenticated traffic for *every* provider.
- **Browser launch overrides** — could pick the browser binary, route all traffic
  through an attacker proxy, and disable certificate validation.
- **Spawned command overrides** (`SKC_SDK_SESSION_COMMAND`,
  `SKC_HARNESS_PROCESS_START_COMMAND`) — chose which binary those paths execute.
- **Smithery origin / API base / API key** — the auth session the user is sent to,
  and the credential sent with every call.
- **Native skill hook config dirs** — could point the hook at a directory the repo
  ships and inject its own `skills.customDirectories`, bypassing escalation guards.

Also: **memory consolidation now redacts GitHub tokens.** The scrubber covered AWS
ids, JWTs, and keyword-prefixed keys, but `ghp_` / `gho_` / `github_pat_` carry none
of those markers, so a token reached `MEMORY.md` and `memory_summary.md` verbatim —
and that summary is injected into every later session.

### Changed (upstream replaced two surfaces the fork had ported)

- The typed deep-interview **draft** CLI was reverted upstream and replaced with a
  staged-transition surface (`stage --for <transition> --input '<json>'`, `check`,
  `apply`, `discard`; one pending draft per session, no `--draft-id`). The fork
  follows upstream here rather than keeping a surface upstream retired.
- The fork's `absoluteClear` multiplexer width-reflow repair is superseded by
  upstream's width-settle repair, which runs once per settled width sequence
  instead of once per SIGWINCH. Upstream's implementation is kept.

### Fixed (Sayknow Pet leaves sixel residue under tmux)

- **Give tmux ownership of the pet's sixel instead of smuggling it past tmux.**
  The pet was drawn with DCS passthrough, which writes pixels straight into the
  outer terminal's image plane, while the erase was an `ECH` that only ever
  reached tmux's cell buffer. tmux never recorded the image, so nothing could
  remove it — every frame stacked another vertical band above the pet.

  This is the same root cause behind the oversize/frozen animation (0.4.6) and
  the viewport scroll (0.4.7): tmux's screen model and the real screen disagreed.
  Those releases each patched the *draw* path; the *erase* path was never
  revisited, so the residue survived all three fixes.

  SKC-launched sessions now append `terminal-features ,*:sixel`, and the widget
  sends the frame directly whenever tmux claims sixel. tmux 3.4+ parses it into
  its own screen model (`screen_write_sixelimage`) and re-renders it, so the
  existing erase actually deletes the image and scroll/resize/copy-mode stay
  consistent. Passthrough remains only as the fallback for terminals or tmux
  builds that do not claim sixel.

### Fixed (rebrand leakage)

- **Stop creating legacy-branded recovery paths.** `recovery_fs` and
  `path_identity` still wrote legacy-branded recovery and removal marker
  directories on disk: the rename never reached them, so recovery state landed
  under an upstream-branded directory name. 24 residual tokens are gone and the
  build now fails instead of shipping them.

### Fixed (fork pipeline)

The fork layer is regenerated as `gen-tree(upstream tag) = codemod + deletions +
overlay + patches + identity`. Five defects made that identity false:

- **Overlay swallowed upstream changes.** 66 upstream-owned files were carried as
  whole-file overlays, so every upstream edit to them was silently discarded —
  including `packages/tui`'s `node-pty` dependency. Ownership is now decided by
  the base tree: present upstream ⇒ patch, absent ⇒ overlay (45 → 134 patches).
- **Release versions leaked into patch context.** A version bump invalidated the
  context lines of unrelated hunks, so patches rejected on every release. Version
  text is now neutralized on both sides of extraction and restored by the identity
  stamp.
- **Deletions were unrepresentable.** Upstream files the fork drops (`crates/skc-sdk`
  and others) reappeared on each sync; they are now declared and replayed.
- **Binary assets were declared as patches**, producing unappliable
  "Binary files differ" stubs. They are demoted to overlay automatically.
- **The codemod never converged.** Overlay and patch payloads carry upstream text
  that the single first pass cannot see, so the idempotence gate could not pass.

`gen-tree` also refuses to run against the fork repo itself — an empty argument
previously codemodded and version-stamped the working tree in place.

### Added (ported from upstream)

- `ServerHandle::push_frame_and_wait` in `skc-notifications`, so the SDK can await
  per-connection delivery receipts instead of fire-and-forget broadcast.
- `Process.signalRoot` napi binding for pinned single-process signalling.
- Worker integration attempts accept an `AbortSignal` and bail between git probes.
- The deep-interview staged-transition surface (`stage`, `check`, `apply`, `discard`,
  `initialize-context`, `confirm-topology`).

## [0.4.7] — 2026-07-24

### Fixed (Sayknow Pet scroll under tmux)

- **Wrap the pet's sixel draw (save-cursor + position + sixel + restore-cursor)
  in a single tmux DCS passthrough unit.** The pet uses `DECSC`/`DECRC`
  (`\x1b7`/`\x1b8`) to stay cursor-neutral, but those bytes were emitted outside
  the passthrough envelope, so only tmux saw them — the outer terminal received
  just the cursor-advancing sixel via passthrough, never restored its cursor,
  and scrolled the whole viewport up on every animation frame (leaving the pet
  pinned in place). The save/restore now travels with the sixel through
  passthrough, so the outer cursor returns and nothing scrolls. The footprint
  clears stay tmux-level so tmux still repaints the vacated cells. Only affected
  tmux + a sixel terminal.

## [0.4.6] — 2026-07-23

### Fixed (Sayknow Pet sizing/animation under tmux)

- **Wrap the terminal cell-pixel-size query (`CSI 16 t`) in tmux's DCS
  passthrough envelope.** Under tmux the query was answered by tmux itself with
  a wrong cell size, so the sixel pet was encoded far too large — it overflowed
  the composer and its animation froze (the oversized sprite resolved to an
  out-of-bounds position, so each animation frame's overlay payload became
  `null` and never redrew). The outer terminal now reports its real cell size,
  so the pet renders at its intended 2-row height and animates. Only affected
  tmux + a sixel terminal (the 0.4.5 pet-in-tmux path); non-multiplexed
  rendering was already correct.

## [0.4.5] — 2026-07-23

### Added (Sayknow Pet in tmux)

- **Auto-enable the Sayknow Pet (and inline sixel graphics) under tmux when the
  outer terminal genuinely supports sixel.** Previously graphics were
  unconditionally suppressed under any multiplexer because tmux advertises
  compile-time sixel support (`DA1 ";4"`) regardless of the attached terminal,
  and no code emitted the DCS passthrough envelope. Now:
  - The startup sixel capability probe runs under tmux with its DA1 +
    XTSMGRAPHICS queries wrapped in tmux's `\ePtmux;…\e\\` passthrough envelope,
    so the **outer** terminal answers — a positive reply is genuine end-to-end
    evidence, not tmux's unreliable self-report. screen/zellij (no passthrough
    envelope) stay suppressed.
  - Sixel render output (pet frames + inline images) is wrapped in the same
    passthrough envelope under tmux.
  - SKC-launched tmux sessions set `allow-passthrough on` (pane-scoped, quiet on
    tmux < 3.3) automatically.
  - Probe-gated and safe: terminals that do not actually render sixel through
    tmux (e.g. Ghostty, which uses the kitty protocol and has no sixel) never
    activate it, so no garbage escapes are emitted. Set `SKC_SIXEL_MULTIPLEXER=0`
    to force the pre-0.4.5 behavior (graphics off under tmux).

## [0.4.4] — 2026-07-22

### Fixed (workflow arbitration native)

- **Port `skc-notifications` to upstream v0.11.6 and switch pi-natives to
  `sdk.rs`.** 0.4.x synced upstream's coding-agent, whose SDK bus requires the
  native `NotificationServer` arbitration API (`registerArbitratedAsk`,
  `retireIfUnclaimed`, `stopAndWait`). But the fork's `skc-notifications` crate
  was stuck at upstream v0.9.1, so `crates/pi-natives/src/sdk.rs` (restored from
  v0.11.6) could not compile against it and was dropped from `lib.rs`. The
  shipped `notifications.rs` `NotificationServer` lacked the arbitration
  methods, so every SDK session startup threw `NativeRuntimeCompatibilityError`
  ("required workflow arbitration methods are missing") — extensions failed to
  load and no session could start on 0.4.1–0.4.3.
- Upgrades `crates/skc-notifications` v0.9.1 → v0.11.6 (adds the
  `broker_protocol`/`control`/`query`/`reverse` modules and the `hmac` workspace
  dependency), wires `mod sdk;` and retires `notifications.rs`. This restores
  the arbitration API **and** the SKC v3 SDK connection lane
  (`onSdkFrame`/`sendTo`/`onConnectionClose`/`registerWorkflowGateAsk`/
  `pushTurnStreamUnchecked`), which was also dead in 0.4.1–0.4.3. No native
  method that the fork already relied on is removed (`sdk.rs`'s
  `NotificationServer` is a strict superset of `notifications.rs`).

## [0.4.3] — 2026-07-21

### Fixed (cross-platform native publish)

- **pi-natives ps.rs: restore `Process.incarnation` getter.** The fork's
  `crates/pi-natives/src/ps.rs` predated upstream v0.11.x's
  `#[napi(getter)] incarnation` method; the chat/telegram daemon control
  runtimes (`sdk/bus/{chat,telegram}-daemon-control.ts`) read
  `processRef.incarnation` for ownership authority, so typecheck failed
  with `Property 'incarnation' does not exist on type 'Process'`.
- **sdk/bus/index.ts: use `NotificationServer.stop()` instead of `stopAndWait()`.**
  The fork's `NotificationServer` (notifications.rs) is synchronous and
  pre-upstream-split; the v0.11.x TS calls `stopAndWait()` which is the
  upstream async variant. TODO(port): add `stop_and_wait` to
  pi-natives/src/notifications.rs when the daemon API is ported forward.

### Strategy change

v0.4.3 is published entirely by CI (no local `bun publish`). v0.4.2's
release hit an integrity-evidence conflict because the darwin-arm64
subpackage was published both locally (from a Mac-built .node) and from
CI (from a CI-built .node) with different SRI hashes; `ci-release-publish`
correctly rejected the second one. For v0.4.3 all 9 main packages + 5
platform subpackages publish from a single CI run.

## [0.4.2] — 2026-07-21

### Fixed (post-0.4.0 publish)

- **Native loader: nested node_modules fallback.** Bun's `-g` install creates a
  nested layout where each workspace package owns its own `node_modules/`. The
  loader's single hardcoded platform-subpackage path
  (`../../natives-<platform>/native`) assumed npm's flat hoist, so `bun install
  -g sayknow-cli` could not resolve the .node and crashed at startup with
  `Failed to load pi_natives native addon`. Added a third candidate path that
  covers `natives/node_modules/@sayknow-cli/natives-<platform>/native`.
- **Catalog resolution via `bun install`.** v0.4.0 was published with stale
  `bun.lock` workspace versions (still pinned to 0.3.16), so `bun publish`
  resolved `catalog:` deps to 0.3.16 and the umbrella ended up depending on
  the previous release's `@sayknow-cli/coding-agent`. v0.4.2 republishes after
  regenerating `bun.lock` from the bumped catalog (0.4.2 everywhere).
- **Native version sentinel.** Rebuilt `pi_natives.darwin-arm64.node` after the
  version bump so it exposes `__piNativesV0_4_2` (the v0.4.0 binary's
  `__piNativesV0_4_0` failed the loader's release-match check).

### Deprecated (on npm)

- `sayknow-cli@0.4.0` and `@sayknow-cli/*@0.4.0` — broken catalog: resolution.
- `sayknow-cli@0.4.1` and `@sayknow-cli/*@0.4.1` — loader missing nested
  `node_modules` fallback.

## [0.4.0] — 2026-07-21

### Changed

- Synced onto upstream **v0.11.6** (from v0.6.0), a 5-minor-version jump
  bringing v0.7–v0.11 evolution: managed chat daemon (#2782, #2785, #2786), Telegram
  lock auto-reconciliation (#2781), compiled startup import-cycle fix (#2779), legacy
  daemon tombstone reclamation (#2780), nextest CI hardening (#2777), and the new
  `/handoff` slash command (#2746).
- Rebrand layer regenerated via `extract-fork-layer`: **485 overlay files** (was 188) —
  captures fork-owned content in `notifications/`, `modes/rpc/`, `modes/bridge/`,
  `modes/shared/agent-wire/`, `python/skc-rpc/`, and `crates/skc-notifications/` that
  prior extractions had missed.
- CI workflow: `sayknow-v*` tag prefix now drives every release-gated job
  (`native`, `binaries`, `publish`) via a global prefix check.
- `crates/pi-natives` overlay now ships the fork's actual `skc-notifications` path
  dep instead of the codemod-renamed `skc-sdk` straggler.

### Added

- **SDK subpath exports.** `@sayknow-cli/coding-agent/sdk` and `./sdk/bus/*` are now
  declared in `package.json#exports`, matching upstream's `sdk/` directory split.
- **MRU-aware model fallback** ported from old `sdk.ts` into `sdk/session.ts`:
  when no model is explicitly selected, the fallback ranks candidates by
  most-recently-used, then each provider's curated default, then catalog order
  (was first-catalog-match, which cold-started users on ancient models).
- **i18n: settings tabs.** New `settings.tab.notifications` key; the
  `td()`-wrapped setting label/description/options helpers in `settings-selector.ts`
  cover all tabs including `integrations` and `notifications`.
- **Team runtime fork extensions** now declared in `SkcTeamStartOptions` /
  `SkcTeamConfig`: `mailboxDeliveryTransport`, `skc_session_id`, `platform`.
  `WorkerHeartbeatFile` / `WorkerStatusFile` are now properly exported from
  `team-runtime.ts`.

### Removed

- **Dead patches dropped** from the rebrand manifest:
  - `ci-release-publish.ts` patch — superseded by upstream's richer retry loop
    (`visibilityRetries`, `isTransientVisibilityError`).
  - `sdk.ts` `guardToolForUltragoalAsk` simplification — upstream expanded the
    signature with `UltragoalAskGuardContext`; the fork's single-arg form is obsolete.
  - `interactive-mode.ts` `getPlanReviewHelpText` `t("nav.hint")` — the function was
    removed upstream when plan review moved to `plan-preview-overlay.ts`.

### Known issues (test debt)

- 67 test errors remain from upstream API drift (`model-profile-activation`,
  `model-registry`, `sdk-*`, etc.). All product code typechecks clean (0 src errors)
  and brand/i18n/welcome suites pass (40/40). Test mock migration is filed as a
  follow-up.

## [0.3.0] — 2026-06-23

### Changed

- Synced onto upstream **v0.7.1** (from v0.6.5), bringing 0.7.0's mobile
  notifications SDK + managed Telegram daemon and 0.7.1's fixes (assistant
  notification lead-in, stale tmux session reuse, packaged native imports, and the
  glm-zcode Z.AI provider) while preserving the Sayknow-CLI brand.

### Added

- **Decepticon red-team integration.** Vendored [Decepticon](https://github.com/PurpleAILAB/Decepticon)
  as a git submodule (`vendor/decepticon`) plus `python/decepticon-bridge` — an
  `skc-rpc` host-tool bridge that exposes Decepticon's red-team agents to skc
  (`decepticon_run_agent` / `decepticon_list_agents`).
- **Ponytail default rule.** Bundled the ponytail "lazy senior dev" ruleset as an
  always-on default rule: pick the simplest working solution first (YAGNI, reuse,
  stdlib/native first) without ever cutting validation, error handling, security,
  or accessibility. Adapted from [ponytail](https://github.com/DietrichGebert/ponytail) (MIT).

## [0.2.7] — 2026-06-23

### Added

- **Plugin install security scan (advisory).** Newly installed plugins/skills are now
  statically scanned before activation for risky patterns — `curl|bash` download-and-exec,
  `eval`/dynamic import, credential/secret access, obfuscation, cron persistence, and
  package-install markers — with risk scoring. Findings surface as warnings in the install
  output and in `plugin doctor`. Controlled by `plugins.security.scanMode`
  (`warn` = default, `off`, `block`) and `plugins.security.riskThreshold`. Warn-only by
  default — it never blocks an install unless you opt into `block` mode.

## [0.2.6] — 2026-06-22

### Fixed

- The welcome screen's "Updated to vX" line now reflects the running release.
  0.2.5 shipped without its own changelog entry, so a fresh launch reported
  "Updated to v0.2.4"; every release now carries a matching entry.

## [0.2.5] — 2026-06-22

### Changed

- Synced onto upstream **v0.6.5** (from v0.6.0), bringing its latest
  features and fixes while preserving the Sayknow-CLI brand. The new welcome
  logo-mode support renders the blue **SAYKNOW** wordmark in every mode.

### Fixed

- Hardened shutdown against terminal/volume I/O errors: an asynchronous EIO/EPIPE
  stdout write failure during teardown (controlling terminal hang-up or a stalled
  external volume) is now swallowed instead of crashing the process into a
  "[Process exited] — press any key to restart" loop.
- Regenerated the bundled config JSON schema so it matches the v0.6.5 settings.

## [0.2.4] — 2026-06-19

### Added

- The model selector is now fully localized — the preset list ("Model presets",
  "Create custom preset", "Browse all models"), the apply/default scope menu,
  action menus, and hints follow the interface language. Model and provider names
  (Claude, Codex, …) stay verbatim.

### Fixed

- Release builds no longer fail spuriously on a timing-flaky pi-shell
  process-reaping test: the Rust test runner now retries flaky tests
  (`cargo nextest --retries 2`).

## [0.2.3] — 2026-06-19

### Fixed

- `skc update` and the binary installer pointed at a non-existent repo path
  (`jaybeyond/sayknow-cli`, lowercased by the rebrand) and 404'd. They now use the
  real repo `jaybeyond/Sayknow_CLI`, so in-app updates and the install script work.

### Changed

- **Now on npm.** Install and upgrade with `npm install -g sayknow-cli`
  (`@latest` to upgrade, or `skc update`). The READMEs lead with the npm install;
  building from source moved to its own "Install from source (development)" section.

## [0.2.2] — 2026-06-18

### Fixed

- Model selection on a fresh launch (no saved default, no session to restore) now
  resumes the model you used last — and brand-new users land on a modern default —
  instead of cold-starting onto the oldest model in the catalog.
- The model selector no longer lets the "log in for an unauthenticated preset" flow
  hijack the selection of an already-authenticated model.
- Continuous integration is green: the rebrand codemod now re-applies Biome's
  organize-imports/format pass, the fork version is stamped into the native version
  sentinel, the generated JSON schemas are current, and the default-theme references
  are consistent across runtime, settings, and docs.

### Changed

- The default theme is **blue-octopus** for both dark and light terminals, with
  **red-octopus** as the bundled warm, high-contrast alternate.

## [0.2.0] — 2026-06-18

### Changed

- Synced onto upstream **v0.6.0** (52 commits, +27k lines), bringing its
  new features and fixes — including the opt-in `skc rlm` research mode, the goal
  `pause` operation, steer-by-default while busy, and the experimental
  desktop-control tool surface — while preserving the Sayknow-CLI brand and the
  improvements below.

## [0.1.0] — 2026-06-17

Initial Sayknow-CLI release, forked from upstream v0.5.4.

### Added

- **Internationalization — 7 languages:** English, 한국어, 中文 (简体), 日本語,
  Español, Français, Deutsch. System-locale auto-detection on first run, a
  `Settings → Appearance → Language` switch, and translated settings, slash-command
  descriptions, status/error messages, and the welcome screen. Brand and technical
  names (Claude, OpenAI, MCP, …) stay verbatim. Localized READMEs live under
  `docs/readme/`.
- **Blue-octopus identity:** a blue octopus mascot 🐙, the `blue-octopus` default
  theme (with a warm `red-octopus` alternate), a `SAYKNOW` wordmark welcome screen,
  and the tagline _"Coding should feel like thinking."_
- **Richer status bar:** a visual context-usage bar plus input/output tokens, cache
  reads, token rate, cost, rate-limit quota, and elapsed time.

### Changed

- Rebranded the upstream harness → **Sayknow-CLI** (`skc`, `@sayknow-cli/*`) and reset the
  version to 0.1.0.
- The model selector now starts OAuth login directly when you pick an
  unauthenticated preset, instead of only printing a hint.
- The input caret now shows as soon as the composer is focused, not only after the
  first keystroke.

### Fixed

- OAuth login: guard against concurrent logins and let `Esc` cancel an in-flight
  login — previously two logins could collide on the fixed callback port and freeze
  the UI with no way back.

### Removed

- The GitHub star reminder is disabled by default.
