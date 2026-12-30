<p align="center">
  <img src="../../assets/hero.png" alt="Bannière Sayknow-CLI avec la mascotte pieuvre sculpturale" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>Coder devrait ressembler à penser.</strong><br />
  Un harnais d'agent de code rapide et multi-session avec workflows structurés, QuickJS Code Mode MCP, compétences intégrées de design et de sécurité, et vérification durable.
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
  <b>Français</b> ·
  <a href="README.de.md">Deutsch</a>
</p>

> Sayknow-CLI est un projet bêta en évolution rapide. Vérifiez les résultats et les reçus de tests avant de vous y fier pour des changements critiques.

## Qu'est-ce que Sayknow-CLI ?

Sayknow-CLI (`skc`) est un harnais externe d'agent de code qui s'exécute directement dans votre dépôt ou git worktree avec un workflow compact et auditable :

```text
sonar -> blueprint -> voyage
                     └─ exécution parallèle optionnelle avec octo sur tmux
```

## Points forts

- **Démarrage rapide, démon multi-session partagé et client Rust natif** : `skc serve` héberge plusieurs sessions `AgentSession` sur un Unix Domain Socket local, associé au client Rust `skc-fast` (~685 Ko, ~4,4 ms jusqu'à la première saisie, ~2 Mo RSS) et au chargement différé du CLI (6–7× plus rapide sur `--version`/`--help`, 4× moins de RSS).
- **QuickJS WASM Code Mode MCP et `eval` isolé** : tous les serveurs MCP internes (`sdk`, `coordinator`/`hermes`, `antigravity`) et la passerelle MCP externe (`mcp.codeMode: true`) convergent vers deux outils fixes (`search` + `execute`) avec plafond de 128 Mio et blocage fail-closed ; `eval` s'exécute également dans un thread QuickJS WASM isolé.
- **Contrôle universel du raisonnement et routage par 9 spécialités** : `/model` et `/effort` couvrent Anthropic, OpenAI, Google, xAI, DeepSeek et 9 spécialités de sous-agents, affichent les modes de contrôle et protègent les modèles toujours actifs (`supportsThinkingOff()`).
- **25 compétences UI intégrées, audit de sécurité et ingénierie** : inclut `stageshow`, `stylegallery`, `impeccable`, `emil-design-eng`, etc., avec divulgation progressive hybride (**73–81 % de charge initiale en moins**, chargement groupé en un tour et recherche à la demande), plus `security-review` et 5 compétences d'artisanat logiciel.
- **Antigravity ACP natif, contrôle macOS en arrière-plan et mode `/night`** : intégration native d'Antigravity ACP dans la TUI (`ctrl+o`), contrôle macOS Accessibility en arrière-plan avec garde-fou (`/computer`), mode nocturne `/night` avec briefing matinal Telegram et résumés détectant automatiquement la langue de conversation en 7 langues.

## Installation et démarrage rapide

Installez le binaire autonome précompilé depuis [GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases) (macOS, Linux et Windows — **sans Bun, Node ni Rust**) :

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

Pour mettre à jour ensuite, exécutez `skc update` dans votre terminal (pour migrer depuis une ancienne installation npm ou Bun, voir le [README en anglais](../../README.md#install)).

```sh
skc                              # lancer dans le dépôt courant
skc serve                        # démarrer le démon multi-session partagé
skc --tmux --worktree my-task    # lancer dans un worktree isolé avec tmux
```

## Identité TUI et marque

<p align="center">
  <img src="../../assets/character.png" alt="Mascotte pieuvre Sayknow-CLI" width="160" />
</p>

Le thème sombre par défaut est **ink-octopus** et le thème clair est **blue-octopus-light**, accompagnés de `red-octopus`, `glow-octopus`, `violet-octopus` et des thèmes de migration `claude-code`, `codex` et `opencode`.

Pour la documentation complète (plugins, rétro-ingénierie REA, configuration et développement), consultez le [README en anglais](../../README.md). Licence MIT dans [`LICENSE`](../../LICENSE).
