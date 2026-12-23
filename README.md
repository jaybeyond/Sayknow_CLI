<p align="center">
  <img src="assets/hero.png" alt="Sayknow-CLI hero banner with the sculptural coral-amber octopus mascot" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>Coding should feel like thinking.</strong><br />
  A fast, multi-session coding-agent harness with structured workflows, QuickJS Code Mode, bundled design &amp; security skills, and durable verification.
</p>

<p align="center">
  <a href="https://github.com/jaybeyond/Sayknow_CLI/releases"><img alt="Release" src="https://img.shields.io/github/v/tag/jaybeyond/Sayknow_CLI?sort=semver&label=release&style=flat-square&color=f59e0b"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/jaybeyond/Sayknow_CLI?style=flat-square&color=22c55e"></a>
  <a href="https://github.com/jaybeyond/Sayknow_CLI/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/jaybeyond/Sayknow_CLI?style=flat-square&color=eab308"></a>
  <a href="https://github.com/jaybeyond/Sayknow_CLI/issues"><img alt="Issues" src="https://img.shields.io/github/issues/jaybeyond/Sayknow_CLI?style=flat-square"></a>
  <a href="https://bun.sh"><img alt="Built with Bun" src="https://img.shields.io/badge/runtime-Bun%20%2B%20Rust-0f172a?style=flat-square&logo=bun&logoColor=fbf0df"></a>
  <a href="#languages"><img alt="i18n" src="https://img.shields.io/badge/i18n-7%20languages-38bdf8?style=flat-square"></a>
</p>

<p align="center">
  <b>English</b> ·
  <a href="docs/readme/README.ko.md">한국어</a> ·
  <a href="docs/readme/README.zh.md">中文</a> ·
  <a href="docs/readme/README.ja.md">日本語</a> ·
  <a href="docs/readme/README.es.md">Español</a> ·
  <a href="docs/readme/README.fr.md">Français</a> ·
  <a href="docs/readme/README.de.md">Deutsch</a>
</p>

> Sayknow-CLI is an active, rapidly evolving beta project. Verify outputs and test receipts before relying on them for critical changes.

## What is Sayknow-CLI?

Sayknow-CLI (`skc`) is an external coding-agent harness that runs directly in the repository or git worktree you choose. Instead of sprawling hidden prompts or patching other tools, SKC gives the agent a compact, auditable workflow surface:

```text
sonar -> blueprint -> voyage
                     └─ optional octo execution when parallel tmux workers help
```

Run `skc` standalone, attach multiple terminals to a shared resident daemon (`skc serve`), or run it beside Codex CLI, Claude Code, OpenCode, or Google Antigravity whenever you want consensus planning, persistent verification evidence, tmux-backed workers, or isolated worktrees.

## Highlights

### Fast startup, shared multi-session daemon & native Rust frontend
- **Shared multi-session daemon (`skc serve`)**: host multiple concurrent `AgentSession` instances inside one resident process over a local Unix Domain Socket (`~/.skc/agent/run/session-daemon.sock`), sharing tools and configuration across terminals.
- **Native Rust fast client (`skc-fast`, ~685 KB)**: built in `crates/skc-cli` for sub-10 ms fast paths (`--version`, `--help`, `ping`, `stats`, `sessions`, `stop`), ~4.4 ms interactive time-to-first-input, ~2 MB client RSS, automatic daemon bootstrap, and instant `--standalone` delegation to the full Bun CLI.
- **Lazy-loaded CLI runtime**: heavy provider SDKs (`@anthropic-ai/sdk`, `openai`), search modules, and Mermaid renderers load only when invoked, cutting `--version`/`--help` latency by ~6–7× and CLI entry RSS by 4×.

### QuickJS WASM Code Mode & sandboxed `eval`
- **Fixed 2-tool Code Mode surface (`search` + `execute`)**: all internal tool bridges (`sdk`, `coordinator`/`hermes`, `antigravity`) and default external tool-server bridging (`mcp.codeMode: true` → `mcp_search` + `mcp_execute`) run on a shared QuickJS WASM core (`src/code-mode-mcp`) with `capabilities.tools.listChanged = false` and fail-closed rejection of direct legacy tool calls.
- **Hard-capped WASM isolation**: 128 MiB guest heap, 256 KiB stack cap, interrupt-driven deadlines, per-execute tool-call cap, frozen tool catalog, recursive prototype-pollution scrubbing, image pass-through, and `<loaded-instructions>` preservation.
- **Sandboxed `eval` cells**: JavaScript evaluation runs inside a dedicated QuickJS WASM worker thread (256 MiB heap, interrupt deadlines, no direct host globals like `Bun`, `process`, `fs`, or `fetch`).

### Universal reasoning controls & 9-specialty routing
- **`/model` & `/effort` across every reasoning provider**: configure reasoning levels for Anthropic, OpenAI, Google, xAI, DeepSeek, and custom providers — both for top-level roles and across 9 task specialties (`backendArchitecture`, `frontendDesign`, `research`, `implementation`, `frontendImplementation`, `debugging`, `testing`, `review`, `security`).
- **Control-mode awareness & always-on protection**: menus display `provider/id` and exact control modes (`[adaptive effort]`, `[thinkingLevel]`, `[token budget]`, `[budget + effort]`, `[reasoning effort]`, `[on/off toggle]`), open on the live active level, default `defaultThinkingLevel` to `medium`, and clamp or hide `off` for always-on reasoning models (`o1`/`o3`/`o4-mini`, Gemini 2.5+/3.x Pro, DeepSeek R1/reasoner) via `supportsThinkingOff()`.

### 25 bundled UI design skills, security review & engineering craft
- **Hybrid progressive disclosure for 25 bundled UI skills**: includes `stageshow`, `stylegallery`, `emil-design-eng`, `impeccable`, `motionsites-web-builder`, `givemotion`, `gemini-frontend-design`, `unslop`, `antislop` (and depth packs), `animate`, `apple-design`, `mobile-native`, `appllama-app-design-skill`, and more. Core rules load first with a compact `## Appendix:` index — cutting initial payload by **73–81%** — while `skill({ names: [...] })` loads multiple skills in a single turn and `skill({ name, section })`, `skill://<name>/<appendix>`, and `skill://ui-skills/search?q=...` resolve references on demand.
- **Bundled `security-review` & 5 craft skills**: source-review security methodology (`security-review`) plus `wish`, `text-debt`, `gardener`, `seven-layers`, and `deep-research` compiled directly into SKC with zero manual installation.

### Native Antigravity ACP, background macOS computer control & overnight `/night`
- **Integrated Google Antigravity ACP**: runs natively inside the SKC TUI with collapsible tool activity groups (`ctrl+o`), QuickJS Code Mode bridging, live context fullness tracking, and idle watchdog fallback.
- **Freefall-inspired macOS `computer` tool**: background Accessibility control (`inspect_elements`, `ax_press`, `ax_type`, `ax_focus`) and safe `open` action without moving the cursor or stealing focus, password field blocking (`AXSecureTextField`), deterministic safety confirmations (`computer.mode`, `computer.safetyConfirmations`), Drive-mode human takeover detection, and local `/computer [status|resume]` control.
- **Resilient long sessions & `/night` automation**: automatic provider fallback (`/fallback`), bounded interrupted-step auto-continuation (`retry.autoContinueInterrupted`), overnight `/night` runs (`skc night`) with optional morning Telegram briefings, and conversation-language-aware compaction/handoff/branch summaries localized across 7 languages.

## Install

SKC runs on the [Bun](https://bun.sh) runtime, so install Bun first, then SKC:

```sh
# 1. Install Bun — the skc runtime (skip if you already have bun >= 1.3.14)
curl -fsSL https://bun.sh/install | bash   # Windows: powershell -c "irm bun.sh/install.ps1|iex"

# 2. Install skc, then verify
bun install -g sayknow-cli       # or: npm install -g sayknow-cli
skc --version
```

The package bundles prebuilt native addons for macOS (Intel + Apple Silicon), Linux (x64/arm64), and Windows (x64), so there is **no Rust toolchain or build step**. Bun is the one prerequisite: the `skc` launcher runs on Bun and will not start without it.

### Upgrading

```sh
npm install -g sayknow-cli@latest    # or run `skc update` in your terminal
```

On startup `skc` shows an **Update Available** notice when a newer release exists. Run `skc update` from your **terminal** (not inside an skc session) to fetch it.

> **Untrusted repositories:** Bun reads `bunfig.toml` from the current folder before `skc` starts, and that file can run code. On macOS and Linux an npm or Bun install protects its launcher on its first run, so run `skc --version` once from your home folder after installing. An install you cannot write to, such as one made with `sudo npm install -g`, stays unprotected, and `skc --version` says so. On Windows, use the standalone binary (`install.ps1 -Binary`) for repositories you do not trust.

> **Coming from an older source install?** If you installed earlier by cloning the repo, switch to the npm build once and updates become one-line from then on:
> ```sh
> rm -f ~/.local/bin/skc           # remove the old source-linked command
> npm install -g sayknow-cli
> ```

## Install from source (development)

For contributing, building `skc-fast`, or running unreleased code. Requires [Bun](https://bun.sh) **and** a [Rust toolchain](https://rustup.rs) (`cargo`).

```sh
git clone https://github.com/jaybeyond/Sayknow_CLI.git
cd Sayknow_CLI
bun install
bun run build:native              # compiles @sayknow-cli/natives (~1 min)
bun run install:dev               # links skc into ~/.local/bin + default skills
skc --version

# Optional: build the 685 KB native Rust fast client (skc-fast)
cargo build --release -p skc-cli
```

Update a source checkout with `git pull && bun run build:native`. If `skc` is "command not found", ensure `~/.local/bin` is on your `PATH` (`echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && exec $SHELL`).

### Windows (native install)

On a clean Windows 11 machine, install Bun first, then build from source:

```powershell
# 1. Install Bun
powershell -c "irm bun.sh/install.ps1|iex"

# 2. Restart the terminal so PATH and the Bun runtime refresh, then confirm Bun
bun --version

# 3. Clone, bootstrap, and verify skc
git clone https://github.com/jaybeyond/Sayknow_CLI.git
cd Sayknow_CLI
bun run install:dev
skc --version
skc --smoke-test
```

`dev:link` places the `skc` launcher on your `PATH`. Restart PowerShell (or sign out/in) if `skc` is "not recognized" after install.

Troubleshooting:
- **`skc` reports an old Bun runtime.** Re-run the Bun installer above, restart the terminal, and ensure `%USERPROFILE%\.bun\bin` is first on `PATH`.
- **`skc.exe` exists but `skc` is "not recognized".** Confirm `%USERPROFILE%\.bun\bin` is listed in `echo $env:Path`, then restart the terminal.

## Quick start

```sh
# Run directly in the current checkout
skc

# Start the shared multi-session daemon and attach fast clients
skc serve
skc-fast -p "summarize failing tests"

# Use a tmux-backed leader session
skc --tmux

# Use an isolated worktree for risky or reviewable work
# --worktree takes an optional branch-like name, not a filesystem path.
skc --tmux --worktree my-task-branch

# If you already created a worktree directory, launch from that directory instead.
cd ../my-task-worktree && skc --tmux
```

Inside a SKC session, use the four public workflows:

```text
/skill:sonar clarify ambiguous requirements
/skill:blueprint build and critique the implementation plan
skc voyage create-goals --brief-file <approved-plan>
skc voyage complete-goals
```

Add `skc octo ...` only when coordinated tmux workers materially help.

## Workflow surface

Sayknow-CLI intentionally exposes exactly four default workflow skills:

| Skill | What it does |
| --- | --- |
| `sonar` | Socratic requirements interview; writes approved specs under `.skc/specs/`. |
| `blueprint` | Consensus planning and approval gate; writes plans under `.skc/plans/`. |
| `voyage` | Durable multi-goal execution ledger tracking revisions, checks, and evidence. |
| `octo` | Tmux-backed parallel worker coordination when parallel execution pays off. |

And four bundled role agents:

| Agent | What it does |
| --- | --- |
| `executor` | Bounded implementation, fixes, and refactors. |
| `architect` | Read-only architecture and code-review assessment. |
| `planner` | Read-only sequencing and acceptance criteria. |
| `critic` | Read-only plan critique and actionability review. |

Bundled UI design skills (`stageshow`, `stylegallery`, `impeccable`, `emil-design-eng`, …), `security-review`, and engineering craft skills (`wish`, `text-debt`, `gardener`, `seven-layers`, `deep-research`) load on demand without expanding the core 4-workflow surface.

## Built-in tools

Tools marked *opt-in* stay off until you enable them in **Settings → Tools** (or `~/.skc/config.yml`).

| Area | Tools |
| --- | --- |
| Files and code | `read`, `write`, `edit`, `find`, `search`, `locate` (find code by meaning), `ast_grep` / `ast_edit` (syntax-aware search and rewrite), `lsp` |
| Shell and runtime | `bash`, `eval` (QuickJS WASM JS / Python cells), `ssh`, `debug`, `bisect`, `calc` |
| Delegation and tracking | `task` (9-specialty subagents), `subagent`, `job`, `monitor`, `cron`, `irc` (talk to running agents), `todo_write`, `goal`, `checkpoint` / `rewind` |
| Git hosting | `github` (*opt-in*, `github.enabled`): pull requests, pushes, CI runs via `gh` · `gitlab` (*opt-in*, `gitlab.enabled`, needs [`glab`](https://gitlab.com/gitlab-org/cli)): `mr_create`, `mr_view`, `mr_list`, `ci_status` for gitlab.com and self-hosted instances |
| Web and devices | `web_search`, `browser`, `computer` (macOS background Accessibility + Drive safety gate), `render_mermaid`, `generate_image` |
| Discovery and bridges | `mcp_search` / `mcp_execute` (QuickJS Code Mode gateway), `search_tool_bm25`, `skill` (batch & section-level progressive disclosure), `skill_discovery`, `ask` |

Pick the tool set for one run with `--tools read,bash,...`; plugin, custom, and external tool names are accepted there too.

## Plugins

SKC loads plugin bundles (tools, hooks, skills, external tool servers) that are hash-checked at install time and quarantined if a file changes afterwards. Manage them with `skc plugin install|list|...`.

**`verification-receipts`** (bundled in this repository) answers "did the tests actually pass on the code that is there now?":

- `verification_run` runs explicit test files with `bun test` or `node --test` and stores an immutable receipt: per-file pass/fail counts plus a fingerprint of the working tree.
- `verification_status` recomputes that fingerprint without rerunning tests and reports `fresh` or `stale` once the code has changed.
- `verification_loop` and its hooks remind you when a background `task` finished without a fresh receipt.

It is advisory, POSIX-only, and needs Node 24.11.1+ for `node --test`. Install it from a checkout:

```sh
git clone https://github.com/jaybeyond/Sayknow_CLI.git
skc plugin install ./Sayknow_CLI/packages/coding-agent/bundles/verification-receipts --user
```

## Reverse engineering with REA

Give SKC a link or an app and ask it to build one like it ("make this", "참고해서 만들어줘", "똑같이 만들어줘"). The built-in `reverse_engineer` tool inspects the shipped product with [REA (Reverse Engineer Anything)](https://github.com/morluto/rea) and reports evidence and limitations before writing code. Supported targets include websites, Electron/JavaScript apps, native binaries, .NET assemblies, and APKs.

The tool stays hidden until such a request arrives and runs the pinned `rea-agents` release via `npx` or `bunx` on first use. Native binary analysis requires Hopper, Ghidra, or IDA. Disable it anytime with `skc config set reverseEngineer.enabled false`.

## Works beside your existing agent or bot

| Tool or bot | Recommended SKC command | Boundary |
| --- | --- | --- |
| Codex CLI | `skc --tmux --worktree <name>` or `skc` | `--worktree` names a SKC-managed sibling worktree; for an existing path, `cd` there first. |
| Claude Code | `skc --tmux` or `skc --tmux --worktree <name>` | SKC does not become a Claude Code extension. |
| OpenCode | `skc` or `skc --tmux` | External-runner workflow only today. |
| Claw Code | `skc --tmux --worktree <name>` | SKC does not install into or replace Claw Code. |
| Google Antigravity | Native Antigravity ACP inside `skc` | Runs inside SKC TUI with collapsible tool groups and QuickJS Code Mode bridge. |
| External controller / bot | The Sayknow-CLI SDK ([`docs/sdk.md`](docs/sdk.md)) & QuickJS Code Mode (`skc mcp-serve sdk`) | Compatible bots drive SKC through the documented SDK/coordinator contract, not scrollback scraping. |

For generic third-party bot setup and provider-independent smokes, see [`docs/bot-integration.md`](docs/bot-integration.md). For evaluating Aside as an opt-in search/context retrieval sidecar, see [`docs/aside-integration.md`](docs/aside-integration.md). For readiness classification across external-control surfaces, see [`docs/external-control-readiness.md`](docs/external-control-readiness.md). For lower-level protocol details, see [`docs/rpc.md`](docs/rpc.md), [`docs/bridge.md`](docs/bridge.md), and [`docs/antigravity-code-mode-mcp.md`](docs/antigravity-code-mode-mcp.md). For remote operator surfaces, see [`docs/sayknow-remote.md`](docs/sayknow-remote.md), [`docs/telegram-remote.md`](docs/telegram-remote.md), and [`docs/messenger-initiated-sessions.md`](docs/messenger-initiated-sessions.md).

## Languages

The interface is localized into **7 languages** — English, 한국어 (Korean), 中文 (简体 / Simplified Chinese), 日本語 (Japanese), Español (Spanish), Français (French), and Deutsch (German). It auto-detects your system locale on first run; switch any time in **Settings → Appearance → Language**, or launch with `LANG=ja_JP.UTF-8 skc`.

Compaction, auto-compaction, handoff, and branch summaries automatically detect the user's most frequently used conversation language (falling back to the active UI locale) and render localized `[compaction]` / `[branch]` chrome across all 7 languages.

## Configuration

Retry, fallback, Code Mode bridging, computer-use safety, and thinking defaults live in `~/.skc/config.yml`:

```yaml
defaultThinkingLevel: medium
mcp:
  codeMode: true            # bridge external tool servers through QuickJS mcp_search + mcp_execute
retry:
  requestMaxRetries: 4
  streamMaxRetries: 100
  maxRetries: 3
  maxDelayMs: 300000
  autoResume: true          # resume an interrupted step once, on the same model
  autoContinueInterrupted: true
  autoContinueMaxAttempts: 3
  maxSilentTimeouts: 3      # stop after this many timeouts with no output
fallback:
  auto: true                # continue on another logged-in provider when the default model is blocked
  maxAttempts: 3            # tries per model in the chain before moving on
computer:
  mode: auto                # auto | background | drive | dry_run
  safetyConfirmations: true
```

`requestMaxRetries` applies before a stream is established; `streamMaxRetries` applies only to replay-safe transient stream failures. Invalid auth, unsupported models/providers, malformed requests, context overflow, user aborts, and permanent quota failures fail fast on the current model; with `fallback.auto` a blocked default model hands over to the next model in `/fallback`.

## TUI identity & brand

<p align="center">
  <img src="assets/character.png" alt="Sayknow-CLI sculptural coral-amber octopus mascot" width="160" />
</p>

The default TUI identity is the SKC **ink-octopus** theme — octopus ink: warm graphite, paper text, one amber accent — for dark terminals, with **blue-octopus-light** for light terminals. A warm **red-octopus** variant is also bundled for those who prefer a darker, high-contrast palette, along with `glow-octopus`, `violet-octopus`, and three migration themes (`claude-code`, `codex`, `opencode`) selectable from Settings or `/theme`. Explicit user theme settings still win. Brand artwork specs live in [`docs/brand-assets.md`](docs/brand-assets.md).

### Bundled theme grid

| Theme | Visual feel | Best fit |
| --- | --- | --- |
| `ink-octopus` | Octopus ink — warm graphite background, paper text, one amber accent. | Default for dark terminals. |
| `blue-octopus-light` | Blue octopus palette in dark ink for light backgrounds. | Default for light terminals. |
| `blue-octopus` | Blue octopus palette with tentacle-blue accents. | Dark alternate. |
| `red-octopus` | Warm red octopus variant with strong status contrast. | High-contrast dark alternative. |
| `glow-octopus` | Deep-sea bioluminescence — teal-black with glowing green and violet. | Dark terminals wanting vivid accents. |
| `violet-octopus` | Plum-dark with lavender accents and apricot secondary. | Soft, colorful dark alternative. |
| `claude-code` | Claude Code-inspired dark palette with terracotta and pink highlights. | Claude Code muscle memory in SKC. |
| `codex` | Crisp dark blue-gray palette with sharp coding-session contrast. | Codex-like dark workspace. |
| `opencode` | OpenCode-inspired dark palette with punchier terminal accents. | OpenCode muscle memory in SKC. |

## Development

Install dependencies, build native bindings, and set up local defaults:

```sh
bun install
bun run build:native
bun run install:defaults
```

The `.node` binary for `@sayknow-cli/natives` is gitignored and required before any CLI invocation (`install:defaults`, `dev:link`, tests).

### Canonical: build and link the dev `skc`

To make the global `skc` command run **this checkout's TypeScript source** (hot to every edit, with skills/natives working), link it onto your `PATH`:

```sh
bun install
bun run dev:link
```

`dev:link` symlinks `skc` → `packages/coding-agent/src/cli.ts` into `~/.local/bin` (override with `SKC_DEV_LINK_DIR`), replaces that managed target, warns and fails if another `skc` shadows it earlier on `PATH`, and runs `--smoke-test` to confirm `@sayknow-cli/natives` loads. Use `bun run install:dev` for the full bootstrap, and check for drift anytime with `bun run dev:doctor`.

> Do **not** use the compiled binary for day-to-day development. `bun --cwd=packages/coding-agent run build` produces a standalone `dist/skc`, but a `bun build --compile` binary cannot dynamically load `@sayknow-cli/natives`. Running from source via `dev:link` avoids this; build the binary only when validating a release.

Run the CLI directly from source without linking:

```sh
bun packages/coding-agent/src/cli.ts --help
```

Default workflow definitions live in source, not committed `.skc` copies:

```text
packages/coding-agent/src/defaults/skc/skills/<name>/SKILL.md
packages/coding-agent/src/prompts/agents/<role>.md
```

For workflow-definition or rebrand-surface changes, run the project gates:

```sh
bun scripts/check-visible-definitions.ts
bun scripts/verify-g002-gates.ts
bun scripts/rebrand-inventory.ts --strict
bun test packages/coding-agent/test/default-skc-definitions.test.ts
```

For a package-by-package map, see [`docs/codebase-overview.md`](docs/codebase-overview.md).

## Contributing

Contributions, bug reports, and release validation are welcome through GitHub Issues and Pull Requests.

## Inspirations and lineage

Sayknow-CLI's default TUI identity is the octopus family: `ink-octopus` as the dark default, `blue-octopus-light` as the light default, and `red-octopus`, `glow-octopus`, and `violet-octopus` alternates, alongside `claude-code`, `codex`, and `opencode` migration themes. It builds on lessons from a small family of agent harnesses while keeping the public SKC surface intentionally focused. Historical attribution is kept in [`NOTICE.md`](NOTICE.md).

## License

MIT — Sayknow-CLI is an independent, MIT-licensed project. See [`LICENSE`](LICENSE).

Sayknow-CLI descends from the original MIT work of Mario Zechner and Can Bölük and has grown well beyond it with its own features, workflows, and brand. As the MIT License requires, the original authors' copyright is retained in [`LICENSE`](LICENSE); historical attribution lives in [`NOTICE.md`](NOTICE.md).
