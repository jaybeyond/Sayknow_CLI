<p align="center">
  <img src="../../assets/hero.png" alt="Sayknow-CLI 조각 문어 마스코트 히어로 배너" width="100%" />
</p>

<h1 align="center">Sayknow-CLI</h1>

<p align="center">
  <strong>코딩은 사고처럼 느껴져야 합니다.</strong><br />
  구조화된 워크플로, 공유 멀티세션 데몬, QuickJS Code Mode MCP, 번들 디자인·보안 스킬과 지속적 검증을 갖춘 고속 코딩 에이전트 하니스.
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
  <b>한국어</b> ·
  <a href="README.zh.md">中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a>
</p>

> Sayknow-CLI는 빠르게 발전 중인 베타 프로젝트입니다. 중요한 변경에 반영하기 전에는 출력 결과와 테스트 영수증을 검증하세요.

## Sayknow-CLI란?

Sayknow-CLI(`skc`)는 선택한 저장소나 git 워크트리에서 바로 실행되는 외부 코딩 에이전트 하니스입니다. 숨겨진 프롬프트를 난립시키거나 다른 도구를 패치하지 않고, 작고 감사 가능한 워크플로 표면을 제공합니다:

```text
sonar -> blueprint -> voyage
                     └─ 병렬 tmux 워커가 유리할 때만 octo 선택 실행
```

단독 실행(`skc`)은 물론, 상주 멀티세션 데몬(`skc serve`)에 여러 터미널을 고속 연결하거나 Codex CLI, Claude Code, OpenCode, Google Antigravity 옆에서 합의된 계획·검증 증거·격리된 워크트리가 필요할 때 함께 사용할 수 있습니다.

## 주요 최신 기능

### 고속 기동, 공유 멀티세션 데몬 & 네이티브 Rust 클라이언트
- **공유 멀티세션 데몬(`skc serve`)**: 상주 프로세스 하나가 로컬 Unix Domain Socket(`~/.skc/agent/run/session-daemon.sock`) 위에서 여러 `AgentSession`을 동시 호스팅해 도구와 설정을 공유합니다.
- **네이티브 Rust 고속 클라이언트(`skc-fast`, ~685 KB)**: `crates/skc-cli`로 빌드되며 `--version`, `--help`, `ping`, `stats`, `sessions`, `stop`을 10 ms 미만으로 처리하고, 대화형 첫 입력 도달 ~4.4 ms, 클라이언트 RSS ~2 MB, 자동 데몬 부트스트랩 및 `--standalone` 즉시 위임을 지원합니다.
- **CLI 런타임 지연 로딩**: `@anthropic-ai/sdk`, `openai`, 검색 모듈, Mermaid 렌더러를 호출 시점에만 로드해 `--version`/`--help` 응답을 약 6~7배 단축하고 진입 RSS를 4배 줄였습니다.

### QuickJS WASM Code Mode MCP & 격리된 `eval` 샌드박스
- **고정 2도구 MCP 표면(`search` + `execute`)**: 내부 MCP 서버(`sdk`, `coordinator`/`hermes`, `antigravity`)와 기본 외부 MCP 브리지(`mcp.codeMode: true` → `mcp_search` + `mcp_execute`) 전체가 공용 QuickJS WASM 코어(`src/code-mode-mcp`) 위에서 동작하며 `capabilities.tools.listChanged = false`와 구 도구 직통 호출 Fail-Closed 차단을 적용합니다.
- **하드캡 WASM 격리**: 게스트 힙 128 MiB, 스택 256 KiB, 인터럽트 데드라인, 실행당 도구 호출 상한, 동결된 카탈로그, 프로토타입 오염 키 재귀 제거, 이미지 패스스루 및 `<loaded-instructions>` 보존을 지원합니다.
- **샌드박스 `eval` 셀**: JavaScript 실행이 전용 QuickJS WASM 워커 스레드(256 MiB 힙, 인터럽트 타임아웃, `Bun`/`process`/`fs`/`fetch` 직접 접근 차단)에서 안전하게 돌아갑니다.

### 전 프로바이더 추론 강도 제어 & 9개 전문 슬롯 라우팅
- **모든 추론 프로바이더에서 `/model`·`/effort` 지원**: Anthropic, OpenAI, Google, xAI, DeepSeek 등 모든 추론 모델과 9개 작업 전문 분야(`backendArchitecture`, `frontendDesign`, `research`, `implementation`, `frontendImplementation`, `debugging`, `testing`, `review`, `security`)에 모델과 추론 강도를 지정할 수 있습니다.
- **제어 모드 표시 및 항상 켜짐 모델 보호**: 메뉴에 `provider/id`와 제어 방식(`[adaptive effort]`, `[thinkingLevel]`, `[token budget]`, `[budget + effort]`, `[reasoning effort]`, `[on/off toggle]`)을 표시하고 현재 활성 레벨로 열리며, `defaultThinkingLevel` 기본값은 `medium`입니다. `supportsThinkingOff()`로 `o1`/`o3`/`o4-mini`, Gemini 2.5+/3.x Pro, DeepSeek R1/reasoner 등 비활성화 불가 모델을 보호합니다.

### 25개 번들 UI 디자인 스킬, 보안 리뷰 & 엔지니어링 크래프트
- **25개 번들 UI 스킬 하이브리드 점진적 공개**: `stageshow`, `stylegallery`, `emil-design-eng`, `impeccable`, `motionsites-web-builder`, `givemotion`, `gemini-frontend-design`, `unslop`, `antislop`, `animate`, `apple-design`, `mobile-native`, `appllama-app-design-skill` 등을 내장합니다. 코어 규칙과 간결한 `## Appendix:` 목차만 먼저 로드해 초기 페이로드를 **73~81% 절감**하고, `skill({ names: [...] })` 단일 턴 배치 호출 및 `skill({ name, section })`, `skill://<name>/<appendix>`, `skill://ui-skills/search?q=...` 온디맨드 조회를 지원합니다.
- **번들 `security-review` & 5개 크래프트 스킬**: 별도 설치 없이 소스 보안 점검(`security-review`)과 `wish`, `text-debt`, `gardener`, `seven-layers`, `deep-research`를 온디맨드로 호출할 수 있습니다.

### 네이티브 Antigravity ACP, 백그라운드 macOS 제어 & 야간 `/night` 모드
- **Google Antigravity ACP 네이티브 통합**: SKC TUI 안에서 접이식 도구 그룹(`ctrl+o`), QuickJS Code Mode MCP 브리지, 실시간 컨텍스트 사용량 추적 및 유휴 감시 폴백과 함께 실행됩니다.
- **Freefall 스타일 macOS `computer` 도구**: 커서를 움직이거나 포커스를 빼앗지 않는 백그라운드 Accessibility 제어(`inspect_elements`, `ax_press`, `ax_type`, `ax_focus`)와 안전한 `open` 액션, 비밀번호 필드 차단(`AXSecureTextField`), 안전 확인 게이트(`computer.mode`, `computer.safetyConfirmations`), Drive 모드 사용자 개입 감지 및 `/computer [status|resume]`을 제공합니다.
- **장기 세션 복원력 & `/night` 자동화**: 자동 프로바이더 폴백(`/fallback`), 중단 단계 자동 이어서 실행(`retry.autoContinueInterrupted`), 텔레그램 아침 브리핑을 지원하는 `/night`(`skc night`), 그리고 대화 언어를 자동 감지하는 7개 언어 압축·브랜치 요약을 제공합니다.

## 설치

SKC는 [GitHub Releases](https://github.com/jaybeyond/Sayknow_CLI/releases)에서 macOS(Apple Silicon + Intel), Linux(x64/arm64), Windows(x64)용 프리빌드 단독 바이너리로 배포됩니다 — **Bun, Node, Rust 툴체인이 필요 없습니다**:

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

설치 스크립트는 릴리즈 매니페스트의 SHA-256 체크섬을 검증한 뒤 `~/.local/bin/skc`(Windows는 `%LOCALAPPDATA%\skc\skc.exe`)에 설치합니다. 이후 업데이트는 터미널에서 `skc update`를 실행하세요.

> **기존 npm 또는 Bun 글로벌 설치에서 전환하는 경우**: 단독 바이너리가 `PATH`에서 우선되도록 기존 패키지를 한 번 제거한 뒤 위 설치 명령을 실행하세요:
> ```sh
> bun remove -g sayknow-cli @sayknow-cli/coding-agent 2>/dev/null || true
> npm uninstall -g sayknow-cli @sayknow-cli/coding-agent 2>/dev/null || true
> curl -fsSL https://raw.githubusercontent.com/jaybeyond/Sayknow_CLI/main/scripts/install.sh | sh
> ```
>
> 소스 개발 설치 및 `skc-fast` 빌드는 [영문 README](../../README.md#install-from-source-development)를 참고하세요.

## 빠른 시작

```sh
# 현재 디렉터리에서 바로 실행
skc

# 공유 멀티세션 데몬 시작 및 고속 클라이언트 연결
skc serve
skc-fast -p "실패한 테스트 요약해줘"

# tmux 기반 리더 세션 실행
skc --tmux

# 격리된 워크트리에서 실행 (--worktree는 파일 경로가 아니라 브랜치형 이름)
skc --tmux --worktree my-task-branch
```

SKC 세션 내부의 4대 공개 워크플로:

```text
/skill:sonar 모호한 요구사항 구체화
/skill:blueprint 구현 계획 수립 및 비평
skc voyage create-goals --brief-file <approved-plan>
skc voyage complete-goals
```

조율된 tmux 워커가 실질적으로 도움이 될 때만 `skc octo ...`를 추가하세요.

## 워크플로 표면

| 워크플로 스킬 | 역할 |
| --- | --- |
| `sonar` | 소크라테스식 요구사항 인터뷰, 승인된 스펙을 `.skc/specs/`에 기록 |
| `blueprint` | 합의 계획 수립 및 승인 게이트, 계획을 `.skc/plans/`에 기록 |
| `voyage` | 수정·점검·완료 증거를 추적하는 지속적 멀티목표 실행 장부 |
| `octo` | 병렬 실행이 유리할 때 tmux 기반 워커 조율 |

번들 역할 에이전트 4종: `executor`(구현·수정·리팩터링), `architect`(읽기 전용 아키텍처·코드 리뷰), `planner`(읽기 전용 순차 계획), `critic`(읽기 전용 계획 비평).

## 내장 도구

*옵트인* 도구는 **Settings → Tools**(또는 `~/.skc/config.yml`)에서 활성화할 때까지 꺼져 있습니다.

| 영역 | 도구 |
| --- | --- |
| 파일 및 코드 | `read`, `write`, `edit`, `find`, `search`, `locate`, `ast_grep` / `ast_edit`, `lsp` |
| 셸 및 런타임 | `bash`, `eval` (QuickJS WASM JS / Python 셀), `ssh`, `debug`, `bisect`, `calc` |
| 위임 및 추적 | `task` (9개 전문 슬롯 서브에이전트), `subagent`, `job`, `monitor`, `cron`, `irc`, `todo_write`, `goal`, `checkpoint` / `rewind` |
| Git 호스팅 | `github` (*옵트인*), `gitlab` (*옵트인*, `glab` 필요) |
| 웹 및 디바이스 | `web_search`, `browser`, `computer` (macOS 백그라운드 AX + 안전 게이트), `render_mermaid`, `generate_image` |
| 탐색 및 MCP | `mcp_search` / `mcp_execute` (QuickJS Code Mode MCP), `search_tool_bm25`, `skill`, `skill_discovery`, `ask` |

## 언어 지원 (Languages)

인터페이스는 **7개 언어**(English, 한국어, 中文, 日本語, Español, Français, Deutsch)로 현지화되어 있으며, 세션 압축·핸드오프·브랜치 요약 시 사용자가 주로 사용한 대화 언어를 자동 감지해 7개 언어 크롬 라벨로 렌더링합니다.

## TUI 정체성 및 브랜드

<p align="center">
  <img src="../../assets/character.png" alt="Sayknow-CLI 문어 마스코트" width="160" />
</p>

기본 다크 테마는 **ink-octopus**(따뜻한 그래파이트 배경, 종이색 텍스트, 앰버 포인트), 라이트 테마는 **blue-octopus-light**입니다. `red-octopus`, `glow-octopus`, `violet-octopus`와 `claude-code`, `codex`, `opencode` 마이그레이션 테마도 Settings 또는 `/theme`에서 바로 선택할 수 있습니다. 브랜드 에셋 규격은 [`docs/brand-assets.md`](../brand-assets.md)를 참고하세요.

## 상세 문서 및 라이선스

- 플러그인(`verification-receipts`), REA 리버스 엔지니어링, 봇·SDK 연동(`docs/sdk.md`, `docs/bot-integration.md`), 전체 설정과 개발 가이드는 [영문 README](../../README.md)를 참고하세요.
- **MIT 라이선스** — [`LICENSE`](../../LICENSE) 및 [`NOTICE.md`](../../NOTICE.md) 참고.
