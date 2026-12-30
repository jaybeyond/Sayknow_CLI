<p align="center">
  <img src="../../assets/hero.png" alt="Banner de Sayknow-CLI con la mascota pulpo escultórica" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>Programar debería sentirse como pensar.</strong><br />
  Un arnés de agente de código rápido y multisesión con flujos estructurados, QuickJS Code Mode MCP, habilidades integradas de diseño y seguridad, y verificación duradera.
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
  <b>Español</b> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

> Sayknow-CLI es un proyecto beta en rápida evolución. Verifica los resultados y recibos de pruebas antes de depender de ellos en cambios críticos.

## ¿Qué es Sayknow-CLI?

Sayknow-CLI (`skc`) es un arnés externo para agentes de código que se ejecuta directamente en tu repositorio o git worktree con un flujo compacto y auditable:

```text
sonar -> blueprint -> voyage
                     └─ ejecución paralela opcional con octo sobre tmux
```

## Novedades principales

- **Inicio rápido, demonio multisesión compartido y cliente nativo en Rust**: `skc serve` aloja múltiples sesiones `AgentSession` sobre un Unix Domain Socket local, acompañado por el cliente Rust `skc-fast` (~685 KB, ~4.4 ms hasta la primera entrada, ~2 MB RSS) y carga diferida en el CLI (6–7× más rápido en `--version`/`--help`, 4× menos RSS).
- **QuickJS WASM Code Mode MCP y `eval` aislado**: todos los servidores MCP internos (`sdk`, `coordinator`/`hermes`, `antigravity`) y la pasarela MCP externa (`mcp.codeMode: true`) convergen en dos herramientas fijas (`search` + `execute`) con límite de 128 MiB y rechazo fail-closed; `eval` también se ejecuta en un hilo QuickJS WASM aislado.
- **Control universal de razonamiento y enrutamiento por 9 especialidades**: `/model` y `/effort` funcionan en Anthropic, OpenAI, Google, xAI, DeepSeek y 9 especialidades de subagentes, mostrando modos de control y protegiendo modelos de razonamiento siempre activos (`supportsThinkingOff()`).
- **25 habilidades integradas de diseño UI, revisión de seguridad y oficio**: incluye `stageshow`, `stylegallery`, `impeccable`, `emil-design-eng` y más con carga progresiva híbrida (**73–81% menos carga inicial**, carga en lote en un turno y búsqueda bajo demanda), junto con `security-review` y 5 habilidades de ingeniería.
- **Antigravity ACP nativo, control macOS en segundo plano y modo `/night`**: integración nativa de Antigravity ACP en la TUI (`ctrl+o`), control macOS Accessibility en segundo plano con puerta de seguridad (`/computer`), modo nocturno `/night` con resumen matutino por Telegram y resúmenes que detectan automáticamente el idioma de la conversación en 7 idiomas.

## Instalación e inicio rápido

Instala el binario independiente precompilado desde [GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases) (macOS, Linux y Windows — **sin necesidad de Bun, Node ni Rust**):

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

Para actualizar después, ejecuta `skc update` desde tu terminal (si vienes de una instalación anterior vía npm o Bun, consulta el [README en inglés](../../README.md#install)).

```sh
skc                              # iniciar en el repositorio actual
skc serve                        # iniciar el demonio multisesión compartido
skc --tmux --worktree my-task    # iniciar en un worktree aislado con tmux
```

## Identidad TUI y marca

<p align="center">
  <img src="../../assets/character.png" alt="Mascota pulpo de Sayknow-CLI" width="160" />
</p>

El tema oscuro predeterminado es **ink-octopus** y el claro es **blue-octopus-light**, además de `red-octopus`, `glow-octopus`, `violet-octopus` y los temas de migración `claude-code`, `codex` y `opencode`.

Consulta la documentación completa (plugins, ingeniería inversa REA, configuración y desarrollo) en el [README en inglés](../../README.md). Licencia MIT en [`LICENSE`](../../LICENSE).
