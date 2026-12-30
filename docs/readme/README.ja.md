<p align="center">
  <img src="../../assets/hero.png" alt="Sayknow-CLI 彫刻調コーラルアンバー・タコマスコットバナー" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>コーディングは、思考のように感じられるべきだ。</strong><br />
  構造化ワークフロー、共有マルチセッションデーモン、QuickJS Code Mode MCP、内蔵デザイン・セキュリティスキル、永続的検証を備えた高速コーディングエージェントハーネス。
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
  <b>日本語</b> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

> Sayknow-CLI は活発に開発中のベータ版プロジェクトです。重要な変更に適用する前に出力と検証レシートを確認してください。

## Sayknow-CLI とは？

Sayknow-CLI (`skc`) は指定したリポジトリや git worktree 上で動作する外部コーディングエージェントハーネスです。コンパクトで監査可能なワークフローを提供します：

```text
sonar -> blueprint -> voyage
                     └─ 並列 tmux ワーカーが有効な場合のみ octo を併用
```

## 主な最新機能

- **高速起動・共有マルチセッションデーモン & ネイティブ Rust クライアント**：`skc serve` がローカル Unix Domain Socket 上で複数セッションを常駐ホストし、約 685 KB の Rust クライアント `skc-fast`（初回入力到達 ~4.4 ms・RSS ~2 MB）と CLI 遅延ロード（`--version`/`--help` 6〜7 倍高速化・RSS 4 分の 1）を組み合わせます。
- **QuickJS WASM Code Mode MCP & サンドボックス `eval`**：内部 MCP サーバー（`sdk`, `coordinator`/`hermes`, `antigravity`）と外部 MCP ゲートウェイ（`mcp.codeMode: true`）を `search` + `execute` の固定 2 ツール面に統合（128 MiB ヒープ上限・Fail-Closed 保護）。`eval` も QuickJS WASM ワーカースレッドで隔離実行します。
- **全プロバイダー推論レベル制御 & 9 専門スロットルーティング**：`/model` と `/effort` で Anthropic・OpenAI・Google・xAI・DeepSeek および 9 専門スロットを設定可能。制御モードを表示し、常時有効な推論モデルを `supportsThinkingOff()` で保護します。
- **25 種の内蔵 UI デザインスキル・セキュリティレビュー・クラフトスキル**：`stageshow`, `stylegallery`, `impeccable`, `emil-design-eng` など 25 種の UI スキルをハイブリッド段階開示で提供（初期ペイロード 73〜81% 削減・単一ターン一括ロード・オンデマンド検索）し、`security-review` と 5 種のクラフトスキルも内蔵します。
- **ネイティブ Antigravity ACP・macOS バックグラウンド操作・夜間 `/night` モード**：TUI 内での Antigravity ACP 統合（`ctrl+o` ツールグループ）、Freefall 風 macOS `computer` バックグラウンド AX 制御と安全ゲート、Telegram 朝ブリーフィング対応の `/night`、会話言語を自動検出する 7 言語ローカライズ要約を備えます。

## インストールとクイックスタート

[GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases) からビルド済みスタンドアロンバイナリをインストールします（macOS / Linux / Windows 対応、**Bun・Node・Rust 不要**）：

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

アップデートはターミナルから `skc update` を実行してください（旧 npm / Bun グローバル導入からの移行は [英語 README](../../README.md#install) を参照）。

```sh
skc                              # 現在のリポジトリで起動
skc serve                        # 共有マルチセッションデーモンを起動
skc --tmux --worktree my-task    # 隔離 worktree で tmux セッションを起動
```

## TUI アイデンティティとブランド

<p align="center">
  <img src="../../assets/character.png" alt="Sayknow-CLI タコマスコット" width="160" />
</p>

ダーク端末のデフォルトは **ink-octopus**、ライト端末は **blue-octopus-light**。`red-octopus`, `glow-octopus`, `violet-octopus` および `claude-code`, `codex`, `opencode` 移行テーマも `/theme` から切替可能です。

詳細なドキュメント（プラグイン、REA リバースエンジニアリング、設定、開発ガイド）は [英語 README](../../README.md) をご覧ください。MIT ライセンスは [`LICENSE`](../../LICENSE) を参照。
