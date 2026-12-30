# sayknow-cli

Sayknow-CLI (`skc`) is distributed as a prebuilt standalone binary on [GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases) — no Bun, Node, or Rust toolchain required:

```sh
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/jaybeyond/Sayknow_CLI/main/scripts/install.sh | sh
skc --version
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/jaybeyond/Sayknow_CLI/main/scripts/install.ps1 | iex
skc --version
```

Update anytime from your terminal with `skc update`.

## Highlights

- **Structured workflow surface**: `sonar` (requirements) → `blueprint` (consensus plan) → `voyage` (evidence ledger) + optional `octo` (tmux parallel workers).
- **Fast startup & shared daemon**: lazy-loaded CLI runtime, shared multi-session daemon (`skc serve`), and native Rust fast frontend (`skc-fast`).
- **QuickJS WASM Code Mode MCP & `eval`**: fixed `search` + `execute` surface across internal and external MCP servers plus isolated QuickJS `eval` cells.
- **Universal reasoning controls**: `/model` and `/effort` across Anthropic, OpenAI, Google, xAI, DeepSeek, and 9 task specialties with always-on reasoning model protection.
- **Bundled design, security & craft skills**: 25 UI skills with hybrid progressive disclosure (`-73% ~ -81%` initial payload), `security-review`, and 5 engineering craft skills.
- **7-language i18n**: localized UI and conversation-language-aware compaction/branch summaries.

This package is a thin public wrapper around `@sayknow-cli/coding-agent`. For full documentation, see [GitHub](https://github.com/jaybeyond/Sayknow_CLI#readme).
