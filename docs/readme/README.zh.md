<p align="center">
  <img src="../../assets/hero.png" alt="Sayknow-CLI 雕塑风珊瑚橙章鱼吉祥物横幅" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>编码应当如思考般流畅。</strong><br />
  面向结构化工作流、共享多会话守护进程、QuickJS Code Mode MCP、内置设计与安全技能及持久验证的高速编程代理框架。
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
  <b>中文</b> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

> Sayknow-CLI 是一个快速演进中的 Beta 项目。在用于关键变更前，请核验输出结果与测试凭证。

## 什么是 Sayknow-CLI？

Sayknow-CLI (`skc`) 是一个外部编程代理框架，直接在你指定的仓库或 git worktree 中运行，提供简洁且可审计的核心工作流：

```text
sonar -> blueprint -> voyage
                     └─ 需要并行 tmux worker 时再启用 octo
```

## 核心亮点

- **极速启动、共享多会话守护进程与原生 Rust 前端**：`skc serve` 通过本地 Unix Domain Socket 托管多个并发 `AgentSession`，搭配约 685 KB 的原生 Rust 客户端 `skc-fast`（交互首字输入约 4.4 ms、客户端 RSS 约 2 MB）及 CLI 延迟加载优化（`--version`/`--help` 提速 6–7 倍，内存降 4 倍）。
- **QuickJS WASM Code Mode MCP 与沙箱 `eval`**：内部 MCP 服务器（`sdk`、`coordinator`/`hermes`、`antigravity`）与外部 MCP 网关（`mcp.codeMode: true`）统一收敛为 `search` + `execute` 固定双工具面，具备 128 MiB 堆上限与 Fail-Closed 保护；`eval` 亦在独立 QuickJS WASM 工作线程中运行。
- **全提供商推理等级与 9 大专长路由**：`/model` 与 `/effort` 支持 Anthropic、OpenAI、Google、xAI、DeepSeek 及 9 个子代理专长槽位，显示控制模式并自动保护常开推理模型（`supportsThinkingOff()`）。
- **25 套内置 UI 设计技能、安全审计与工程工艺**：内置 `stageshow`、`stylegallery`、`impeccable`、`emil-design-eng` 等 25 套 UI 技能（混合渐进披露减少 73–81% 初始载荷，支持单轮批量加载 `skill({ names })` 与按需搜索），以及 `security-review` 与 5 套工程工艺技能。
- **原生 Antigravity ACP、macOS 后台辅助控制与夜间 `/night` 模式**：在 TUI 内原生运行 Antigravity ACP（`ctrl+o` 折叠工具组）；Freefall 风格 macOS `computer` 后台 AX 控制与安全闸门；`/night` 夜间运行与 Telegram 晨报；7 种语言界面及自动检测对话语言的摘要本地化。

## 安装与快速开始

通过 [GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases) 直接安装预构建独立二进制文件（支持 macOS / Linux / Windows，**无需 Bun、Node 或 Rust**）：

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

后续更新请在终端运行 `skc update`（旧版 npm/Bun 全局安装迁移步骤请参阅 [英文 README](../../README.md#install)）。

```sh
skc                              # 当前仓库直接启动
skc serve                        # 启动共享多会话守护进程
skc --tmux --worktree my-task    # 在隔离 worktree 中以 tmux 启动
```

## TUI 视觉与品牌

<p align="center">
  <img src="../../assets/character.png" alt="Sayknow-CLI 章鱼吉祥物" width="160" />
</p>

默认深色主题为 **ink-octopus**，浅色终端默认为 **blue-octopus-light**，同时内置 `red-octopus`、`glow-octopus`、`violet-octopus` 及 `claude-code`、`codex`、`opencode` 迁移主题。

完整文档（插件、REA 逆向工程、配置、开发与门禁）请参阅 [英文 README](../../README.md)。MIT 协议见 [`LICENSE`](../../LICENSE)。
