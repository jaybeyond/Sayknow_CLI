<p align="center">
  <img src="../../assets/hero.png" alt="Sayknow-CLI Banner mit skulpturalem Korallen-Oktopus-Maskottchen" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>Programmieren sollte sich wie Denken anfühlen.</strong><br />
  Ein schnelles Multi-Session-Coding-Agent-Harness mit strukturierten Workflows, QuickJS Code Mode MCP, integrierten Design- &amp; Sicherheits-Skills und belastbarer Verifikation.
</p>

<p align="center">
  <a href="https://github.com/jaybeyond/Sayknow_CLI/releases"><img alt="Release" src="https://img.shields.io/github/v/tag/jaybeyond/Sayknow_CLI?sort=semver&label=release&style=flat-square&color=f59e0b"></a>
  <a href="../../LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/jaybeyond/Sayknow_CLI?style=flat-square&color=22c55e"></a>
  <a href="https://github.com/jaybeyond/Sayknow_CLI/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/jaybeyond/Sayknow_CLI?style=flat-square&color=eab308"></a>
  <a href="https://github.com/jaybeyond/Sayknow_CLI/issues"><img alt="Issues" src="https://img.shields.io/github/issues/jaybeyond/Sayknow_CLI?style=flat-square"></a>
  <a href="https://bun.sh"><img alt="Built with Bun" src="https://img.shields.io/badge/runtime-Bun%20%2B%20Rust-0f172a?style=flat-square&logo=bun&logoColor=fbf0df"></a>
  <a href="#languages"><img alt="i18n" src="https://img.shields.io/badge/i18n-7%20languages-38bdf8?style=flat-square"></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.zh.md">中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <b>Deutsch</b>
</p>

> Sayknow-CLI ist ein sich schnell entwickelndes Beta-Projekt. Prüfe Ergebnisse und Verifikationsbelege vor kritischen Änderungen.

## Was ist Sayknow-CLI?

Sayknow-CLI (`skc`) ist ein externes Coding-Agent-Harness, das direkt in deinem Repository oder Git-Worktree mit einer kompakten, nachvollziehbaren Workflow-Oberfläche läuft:

```text
sonar -> blueprint -> voyage
                     └─ optionale parallele tmux-Worker über octo
```

## Highlights

- **Schneller Start, geteilter Multi-Session-Daemon & nativer Rust-Client**: `skc serve` hostet mehrere gleichzeitige `AgentSession`-Instanzen über einen lokalen Unix Domain Socket, kombiniert mit dem ~685 KB großen Rust-Client `skc-fast` (~4,4 ms bis zur ersten Eingabe, ~2 MB RSS) und Lazy-Loading im CLI (6–7× schneller bei `--version`/`--help`, 4× weniger RSS).
- **QuickJS WASM Code Mode MCP & isoliertes `eval`**: Alle internen MCP-Server (`sdk`, `coordinator`/`hermes`, `antigravity`) sowie die externe MCP-Brücke (`mcp.codeMode: true`) nutzen zwei feste Werkzeuge (`search` + `execute`) mit 128-MiB-Heap-Limit und Fail-Closed-Schutz; `eval` läuft ebenfalls in einem isolierten QuickJS-WASM-Worker.
- **Universelle Reasoning-Steuerung & Routing über 9 Fachgebiete**: `/model` und `/effort` decken Anthropic, OpenAI, Google, xAI, DeepSeek sowie 9 Subagent-Spezialitäten ab, zeigen Steuermodi an und schützen Always-on-Reasoning-Modelle (`supportsThinkingOff()`).
- **25 integrierte UI-Design-Skills, Security-Review & Engineering-Craft**: Enthält `stageshow`, `stylegallery`, `impeccable`, `emil-design-eng` u. a. mit hybrider progressiver Offenlegung (**73–81 % kleinere Initial-Payload**, Batch-Laden in einem Turn und On-Demand-Suche) sowie `security-review` und 5 Craft-Skills.
- **Natives Antigravity ACP, macOS-Hintergrundsteuerung & `/night`-Modus**: Native Antigravity-ACP-Integration in der TUI (`ctrl+o`), Freefall-inspirierte macOS-Accessibility-Hintergrundsteuerung mit Sicherheitsgate (`/computer`), `/night`-Nachtläufe mit Telegram-Morgenbriefing und 7-sprachige Zusammenfassungen mit automatischer Gesprächssprachen-Erkennung.

## Installation & Schnellstart

Installiere die vorkompilierte Standalone-Binärdatei über [GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases) (macOS, Linux und Windows — **kein Bun, Node oder Rust erforderlich**):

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

Spätere Updates erfolgen im Terminal mit `skc update` (Hinweise zum Wechsel von einer älteren npm- oder Bun-Installation stehen im [englischen README](../../README.md#install)).

```sh
skc                              # direkt im aktuellen Repository starten
skc serve                        # geteilten Multi-Session-Daemon starten
skc --tmux --worktree my-task    # in einem isolierten Worktree mit tmux starten
```

## TUI-Identität & Marke

<p align="center">
  <img src="../../assets/character.png" alt="Sayknow-CLI Oktopus-Maskottchen" width="160" />
</p>

Das Standard-Dark-Theme ist **ink-octopus**, das Standard-Light-Theme **blue-octopus-light**, ergänzt durch `red-octopus`, `glow-octopus`, `violet-octopus` sowie die Migrationsthemes `claude-code`, `codex` und `opencode`.

Die vollständige Dokumentation (Plugins, REA-Reverse-Engineering, Konfiguration und Entwicklung) findest du im [englischen README](../../README.md). MIT-Lizenz in [`LICENSE`](../../LICENSE).
