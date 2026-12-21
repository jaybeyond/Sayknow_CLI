# Antigravity Code Mode MCP 전환 기술 문서

이 문서는 Sayknow-CLI(`skc`)의 Google Antigravity ACP용 인프로세스 HTTP MCP 브리지를 기존 다중 도구(Multi-Tool) 노출 방식에서 **Cloudflare Code Mode MCP** (`search` + `execute` 고정 2-도구) 아키텍처로 전환한 설계, 보안 경계, 구현 세부사항, 그리고 검증 결과를 정리합니다.

- 참고 아키텍처: [Cloudflare — Code Mode: the better way to use MCP](https://blog.cloudflare.com/code-mode-mcp)
- 핵심 구현 파일:
  - `packages/coding-agent/src/antigravity/mcp-bridge.ts`
  - `packages/coding-agent/src/antigravity/code-mode-sandbox.ts`
  - `packages/coding-agent/src/antigravity/code-mode-prelude.txt`
  - `packages/coding-agent/src/antigravity/acp-runtime.ts`
  - `packages/coding-agent/src/eval/js/shared/rewrite-imports.ts`
  - `packages/coding-agent/test/antigravity-mcp-bridge.test.ts`

---

## 1. 전환 배경 및 문제 정의

기존 Antigravity ACP HTTP MCP 브리지는 활성화된 모든 SKC 도구(`skill`, `ask`, `task`, `subagent`, `todo_write`, `monitor`, `job`, `ast_grep`, `ast_edit`, `lsp`, 확장 도구, 연결된 외부 MCP 도구)와 `read_internal_url`, `invoke_skc_tool`을 `tools/list`에 1:1 개별 도구로 모두 노출했습니다.

이 전통적 MCP 방식에는 세 가지 구조적 병목이 있었습니다.

1. **도구 수에 비례하는 컨텍스트 팽창**
   - SKC 세션에 30~50개 이상의 도구가 활성화되면 `tools/list` JSON 스키마만 20KB~40KB(수천~1만 토큰)에 달해 매 턴 프롬프트 예산을 소모합니다.
2. **멀티-스텝 도구 호출 시 불필요한 모델 왕복**
   - 여러 도구를 연속 호출하거나 대용량 도구 결과를 필터링·집계할 때도 중간 결과 전체가 컨텍스트에 누적되며 매 단계마다 LLM 턴이 발생합니다.
3. **동적 도구 발견 시 ACP 세션 재오픈**
   - `search_tool_bm25` 등으로 세션 도중 새 도구가 활성화되면 `tools/list` 스냅샷이 달라지므로, ACP 클라이언트(Antigravity)에 새 스키마를 알리기 위해 `invoke_skc_tool` 우회와 다음 턴 `session/new` 재오픈(`needsToolsRefresh`)이 필요했습니다.

### Code Mode MCP 전환 효과

| 항목 | 기존 Multi-Tool MCP | Code Mode MCP (`search` + `execute`) |
| --- | --- | --- |
| `tools/list` 노출 도구 수 | 활성 SKC 도구 수 + 특수 도구 (가변) | **항상 2개 고정** (`search`, `execute`) |
| `tools/list` 스키마 크기 (30개 도구 기준) | 22,703 bytes (~5,676 tokens) | **2,283 bytes (~571 tokens, 89.9% 절감)** |
| 50개 이상 도구 활성화 시 크기 | 선형 증가 | **2,283 bytes 고정 (O(1))** |
| 다중 도구 체이닝 & 결과 필터링 | 매 호출마다 LLM 왕복 | **단일 `execute` 스크립트 내에서 일괄 실행·필터링** |
| 동적 도구 발견 (`search_tool_bm25`) | `invoke_skc_tool` + 다음 턴 `session/new` 재오픈 | **같은 스크립트 안에서 즉시 호출, ACP 세션 유지** |
| 내부 가상 URL (`skill://`, `skc://` 등) | 별도 MCP 도구 `read_internal_url` | `await skc.readInternalUrl(url)`로 통합 |

---

## 2. 전체 아키텍처

```mermaid
flowchart LR
    subgraph SKC["Sayknow-CLI (skc)"]
        RT["AntigravityAcpRuntime"]
        BR["AntigravityMcpBridge\n(127.0.0.1 Streamable HTTP /mcp)"]
        SB["QuickJS WASM Sandbox\n(code-mode-sandbox.ts)"]
        SBG["AntigravitySessionBridge\n(SKC Tools / Internal URLs / Skill Capture)"]
    end

    AGY["Official Antigravity CLI\n(ACP Server: gemini-4-neon 등)"]

    RT -- "ACP stdio JSON-RPC\n(session/new + mcpServers[skc])" --> AGY
    AGY -- "POST /mcp + Bearer Token\ntools/list -> [search, execute]\ntools/call -> search | execute" --> BR
    BR -- "search(catalog) / execute(skc bridge)" --> SB
    SB -- "JSON-only Host Bridge\n(callTool / readInternalUrl / listTools)" --> BR
    BR -- "validateToolArguments +\nrunWithSkillCapture +\nresolveInternalUrl" --> SBG
```

### 핵심 설계 원칙

1. **단일 코드 모드 브리지(전면 전환)**: 기존 다중 도구 노출과 병존하는 옵션이 아니라, `AntigravityMcpBridge`의 유일한 프로토콜 표면으로 전환합니다.
2. **네이티브 중복 도구 제외와 단일 권한 게이트**: 일반 턴에서는 `read`, `write`, `edit`, `bash`, `find`, `search`, `grep`, `yield`를 제외합니다. 스킬이 턴 도중 계획을 시작할 수 있으므로 YOLO 정책에서도 `--dangerously-skip-permissions`를 쓰지 않고 모든 네이티브 권한 요청이 SKC를 거칩니다(YOLO는 사용자 확인 없이 자동 허용). 계획 중 네이티브 권한은 다음만 허용합니다.
   - 조회(`read`·`search`·`fetch`·`think`)와 SKC MCP 호출
   - read-only 셸 허용 목록(`git status` 등, `skc state`, `skc blueprint --write`). `rawInput.command`가 있으면 제목과 함께 검사합니다.
   - `sonar`·`blueprint`·`voyage`의 편집 중 SKC 워크플로 가드(`assertWorkflowMutationRawPathsAllowed`)가 허용한 것. 대상 경로(`locations`, diff, `rawInput`)가 모두 절대경로여야 합니다. Antigravity는 상대경로를 설치 디렉터리 기준으로 해석하므로 상대경로·경로 없음은 거절합니다. 워크스페이스 realpath 표기는 SKC cwd 표기로 바꿔 검사합니다.
   - `/plan`의 네이티브 편집은 거절하고 계획 파일은 SKC `write`·`edit`로 씁니다. 목표 계획 단계의 SKC `bash`는 허용된 상태·산출물 명령에 한하며, 역할 에이전트 bash와 같이 현재 세션·워크스페이스에 바인딩됩니다(다른 `--session-id`·`--worktree-root` 거절).
3. **로컬 루프백 + 상수 시간 토큰 인증**: `127.0.0.1:0` 임시 포트에 바인딩하며, 세션마다 256-bit 랜덤 Bearer 토큰을 생성해 `crypto.timingSafeEqual`로 검증합니다. `GET`은 `405 Method Not Allowed`, 미인증 요청은 `401 Unauthorized`를 반환합니다.

---

## 3. MCP 프로토콜 명세

### 3.1 `initialize` & `tools/list`

- `initialize` 응답:
  - `serverInfo.name`: `"skc-antigravity-code-mode-bridge"`
  - `capabilities.tools.listChanged`: `false` (`tools/list`가 변하지 않음)
- `tools/list` 응답:
  - `sessionBridge`가 연결되어 있으면 **항상 `[search, execute]` 2개만 반환**합니다.
  - 연결 전에는 `[]`를 반환합니다.
- 그 외의 도구명(예: 과거의 `skill`, `read_internal_url`, `invoke_skc_tool`)을 직접 `tools/call`로 호출하면 `isError: true`와 함께 `search`/`execute` 사용법을 안내하며 fail-closed 처리합니다.

### 3.2 `search` 도구 (읽기 전용 카탈로그 탐색)

입력 스키마:

```json
{
  "type": "object",
  "properties": {
    "code": {
      "type": "string",
      "description": "JavaScript/TypeScript code evaluated against the read-only `catalog` object."
    },
    "query": {
      "type": "string",
      "description": "Optional plain keyword filter across tool names and descriptions."
    }
  },
  "additionalProperties": false
}
```

동작 모드(우선순위 순):

1. **`code` 제공 시**: 읽기 전용 QuickJS 샌드박스(기본 타임아웃 5초)에서 실행합니다. 전역 `catalog` 객체는 동결(`Object.freeze`)되어 주입됩니다.
   - `catalog` 구조:
     ```ts
     interface CodeModeCatalogSnapshot {
       tools: Array<{
         name: string;        // 원본 SKC 도구명 (예: "github:list_issues")
         exposedName: string; // JS 식별자 안전명 (예: "github_list_issues")
         description: string;
         inputSchema: Record<string, unknown>;
       }>;
       internalUrlSchemes: string[]; // ["skill://", "rule://", "memory://", "artifact://", "skc://", "agent://", "local://"]
       hasInternalUrls: boolean;
     }
     ```
   - 예: `async () => catalog.tools.filter(t => t.name.includes("ast")).map(t => ({ name: t.name, schema: t.inputSchema }))`
2. **`query` 제공 시**: 공백 구분 키워드로 `name`, `exposedName`, `description`을 AND 필터링하여 일치 항목의 전체 스키마를 반환합니다.
3. **인자 생략 시**: `{ toolCount, tools: [{ name, exposedName, summary }], internalUrlSchemes, hasInternalUrls }` 형태의 컴팩트 요약 목록을 반환합니다.

### 3.3 `execute` 도구 (샌드박스 스크립트 실행)

입력 스키마:

```json
{
  "type": "object",
  "properties": {
    "code": {
      "type": "string",
      "description": "JavaScript/TypeScript code to execute in the QuickJS sandbox."
    },
    "timeoutMs": {
      "type": "number",
      "description": "Optional execution timeout in milliseconds (1000..600000, default 120000)."
    }
  },
  "required": ["code"],
  "additionalProperties": false
}
```

샌드박스 내부에서 사용 가능한 API(`code-mode-prelude.txt`):

- `await skc.tools.<name>(args)` — Proxy를 통해 활성 SKC 도구를 메서드처럼 호출합니다. `name`은 `exposedName` 또는 원본 `tool.name` 모두 매칭됩니다.
  - 반환값: `{ text: string, imagesCount: number, details?: unknown }`
- `await skc.call(name, args)` — 문자열 도구명으로 직접 호출합니다(`github:list_issues`처럼 특수문자가 있는 원본 이름이나 동적으로 선택된 도구명에 유용).
- `await skc.readInternalUrl(url)` — SKC 내부 가상 URL(`skill://`, `rule://`, `memory://`, `artifact://`, `skc://`, `agent://`, `local://`)을 읽습니다.
  - 반환값: `{ content: string, sourcePath?: string, contentType?: string, notes?: string[] }`
- `await skc.listTools()` — 현재 시점의 실시간 활성 SKC 도구 카탈로그를 반환합니다. 같은 스크립트 안에서 `search_tool_bm25` 호출 전/후 변화를 즉시 확인할 수 있습니다.
- `console.log/info/warn/error/debug(...)`, `print(...)` — 최대 200줄까지 캡처되어 최종 텍스트 출력 앞에 포함됩니다.
- `await sleep(ms)` — 실행 타임아웃 및 `AbortSignal`에 바인딩된 안전한 대기 함수입니다.

지원하는 코드 작성 스타일:

- **Cloudflare 스타일 함수 반환**: `async () => { ... }` 또는 `() => ...` (`settleCaptured`가 반환된 함수를 자동 실행하고 Promise를 await)
- **Top-level `await` / `return` / 마지막 표현식**: `const r = await skc.tools.ask(...); return r.text;`
- **TypeScript 문법**: `interface`, `type`, 타입 어노테이션, `as` 캐스트 등을 `stripTypeScript`로 자동 제거

### 3.4 특수 SKC 계약 보존

1. **스킬 인스트럭션 인라인 보장 (`skill` 도구)**
   - 내부에서 `skc.tools.skill({ name })`이 실행되면 기존과 동일하게 `runWithSkillCapture` → `getLatestSkillPrompt` → `resolveInternalUrl("skill://<name>")` 순으로 렌더링된 `SKILL.md` 본문을 캡처해 `<loaded-skill-instructions name="...">...</loaded-skill-instructions>` 블록을 결과에 포함합니다.
   - 게스트 스크립트가 `skill`의 반환값을 요약하거나 boolean만 반환해 본문을 누락하더라도, 브리지가 최종 MCP 응답 텍스트에 해당 `<loaded-skill-instructions>` 블록을 자동 첨부합니다. 반대로 스크립트가 이미 본문을 반환(원문 또는 JSON 이스케이프 형태)한 경우에는 중복 첨부하지 않습니다.
2. **이미지 패스스루**
   - 내부 SKC 도구가 반환한 `ImageContent` 블록은 실행 중 수집되어 최종 MCP `tools/call` 응답의 `content` 배열에 `{ type: "image", data, mimeType }`으로 그대로 전달됩니다.
3. **인자 변환·검증 및 활동 로깅**
   - 모든 내부 도구 호출은 `sessionBridge.transformToolCallArguments`와 `validateToolArguments`를 거치며, 개별 도구별로 `onToolActivity` (`in_progress` → `completed` / `failed`)를 발행해 TUI 상태 표시줄에 실시간 반영됩니다.

---

## 4. QuickJS WASM 샌드박스 설계 및 보안 경계

`packages/coding-agent/src/antigravity/code-mode-sandbox.ts`는 SKC의 JS `eval` 샌드박스와 동일한 컴파일 안전 QuickJS WASM 인프라(`quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-sync`)를 사용합니다.

### 4.1 자원 및 실행 제한

| 보호 계층 | 설정값 / 메커니즘 | 목적 |
| --- | --- | --- |
| 게스트 힙 메모리 | `128 MiB` (`setMemoryLimit`) | OOM / 메모리 폭주 차단 |
| 게스트 콜 스택 | `256 KiB` (`setMaxStackSize`) | macOS 보조 스레드 기본 스택(512 KiB) 초과 전 QuickJS가 catch 가능한 `stack overflow` 발생 |
| 실행 시간 제한 | `search`: 5s, `execute`: 기본 120s (`1s..600s` 클램프) | `setInterruptHandler` + 호스트 `setTimeout` 이중 차단 (동기 무한루프 + 비동기 대기 모두 중단) |
| 외부 취소 전파 | `getActiveTurnSignal()` → 내부 `AbortController` | 사용자가 턴을 취소하면 QuickJS 실행과 진행 중인 호스트 SKC 도구 호출을 동시 중단 |
| 출력 크기 상한 | `100,000 chars` | 대용량 출력으로 인한 컨텍스트 폭주 방지 |
| 미정산 Promise 감지 | `pendingDeferreds.size === 0`일 때 즉시 실패 | `await new Promise(() => {})` 같은 영구 행(hang) 방지 |

### 4.2 격리 및 방어 메커니즘

- **호스트 전역 완전 부재**: 게스트에는 `Bun`, `process`, `require`, `fetch`, `Buffer`, `fs`, 환경 변수가 존재하지 않습니다.
- **내장 함수 사전 캡처**: `code-mode-prelude.txt`가 사용자 코드 실행 전에 `JSON.parse`, `JSON.stringify`, `Object.defineProperty`, `Object.freeze`, `Promise`, `Proxy` 등을 클로저로 캡처해 게스트의 프로토타입 변조 영향을 차단합니다.
- **모듈 임포트 차단**: `wrapCode`가 정적 `import`와 동적 `import(...)`를 모두 `__skc_import__`로 치환하며, 프리루드는 이를 `writable: false, configurable: false`로 고정해 항상 예외를 던집니다.
- **JSON-Only 브리지 경계**: 호스트와 게스트 사이에는 JSON 문자열만 오가며, `parseGuestArgsObject`가 `Object.defineProperty`로 평탄한 일반 객체를 재구성해 `__proto__` 프로토타입 오염을 원천 차단합니다.
- **결정적 핸들 해제**: `context.newPromise()`로 생성한 모든 `QuickJSDeferredPromise`와 문자열/에러 핸들은 `pendingDeferreds` 집합으로 추적해 정상 완료·오류·타임아웃·취소 시 `finally`에서 누수 없이 `dispose()`합니다.

### 4.3 구현 중 해결한 엣지 케이스

1. **Top-level `await`와 `wrapCode` 최종 표현식 정산 순서**
   - `wrapCode`는 마지막 표현식이나 마지막 `return`을 `__skc_set_final_expr__((expr), token)`으로 변환하고, top-level `await`/`return`이 있으면 `(async () => { ... })()`로 감쌉니다.
   - 초기 평가 직후 반환되는 값은 외부 async IIFE의 Promise이므로, `settleCaptured`는 먼저 `rawResult`를 `await`한 **뒤에** `hasCaptured ? capturedValue : resolvedRaw`를 확인하도록 구현했습니다. 이를 통해 조기 `return`, 마지막 `return`, 마지막 표현식, 그리고 `async () => { ... }` 함수 반환 4가지 패턴을 모두 일관되게 처리합니다.
2. **TypeScript 문법 + Top-level `return` 동시 사용**
   - `Bun.Transpiler({ loader: "ts" })`는 입력을 ESM 모듈로 파싱하므로 `const x: Item[] = await skc.listTools(); return x;`처럼 top-level `return`이 포함되면 파싱에 실패했습니다.
   - `packages/coding-agent/src/eval/js/shared/rewrite-imports.ts`의 `stripTypeScript`에 `async function __skc_ts_wrap__() { ... }` 래퍼 재시도 및 언래핑 폴백을 추가해, `interface` / `type` / 타입 어노테이션 / `as` 캐스트와 top-level `await` + `return`이 함께 쓰인 코드도 깔끔하게 트랜스파일되도록 수정했습니다.

---

## 5. ACP 런타임 연동 및 세션 안정성

`packages/coding-agent/src/antigravity/acp-runtime.ts`에서의 변경 사항:

1. **시스템 프롬프트 브리지 가이드 (`buildCompactSystemPromptAppend`)**
   - `<skc-acp-bridge>` 블록에 `skc` Code Mode MCP 서버의 2개 고정 도구(`search`, `execute`) 사용법을 제공합니다. 현재 활성화된 SKC 도구명 목록은 시스템 프롬프트가 아니라 매 턴 프롬프트(`antigravity-turn.md`)로 전송합니다.
   - SKC 네이티브 도구 설명 섹션(`<inventory>`, `<tool-priority>`, `<lsp>`, `<ast-tools>`)은 항상 제거합니다. Antigravity는 이 도구들을 직접 호출할 수 없고, 활성 도구가 바뀔 때마다 이 섹션이 다시 렌더링되어 시스템 프롬프트 변경으로 인한 세션 재시작을 일으키기 때문입니다.
   - `await skc.tools.<name>(args)`, `await skc.call(name, args)`, `await skc.readInternalUrl(url)`, `await skc.listTools()`, 그리고 `await skc.tools.skill({ name })` 사용 패턴을 명시합니다.
   - 프롬프트 예산 압박 시에도 `<skc-acp-bridge>` 헤더와 `<skc-runtime>`, `<delegation>`, `<detached-subagents>`, `<soul>`, `[PROJECT]` 우선 블록은 보존됩니다.
2. **동적 도구 발견 시 ACP 세션 유지**
   - 기존 `bridgedToolsSignature` 비교 및 `needsToolsRefresh` 분기를 제거했습니다.
   - `tools/list`가 변하지 않고 도구 목록 섹션도 시스템 프롬프트에서 제거되므로, `search_tool_bm25`로 새 도구가 활성화되어도 `session/new`를 다시 열지 않고 기존 ACP 세션과 캐시를 그대로 유지합니다.
   - 로그인 후 브리지 연결, (도구 목록 외) 시스템 프롬프트 변경, 대화 이력 불일치 시에만 새 세션으로 전환합니다. 현재 턴의 도구 목록·계획 상태·개발자 지시는 이전 대화 요약과 분리해 전송합니다.
3. **유휴 워치독 연동**
   - `AntigravityMcpBridge.activeCallCount`가 `search` 및 `execute` 호출 동안 증가하므로, 장시간 실행되는 `execute` 스크립트(예: `ask` 사용자 응답 대기, `task` 서브에이전트 실행) 중에도 ACP 스트림 유휴 워치독이 오탐 타임아웃을 일으키지 않습니다.

---

## 6. 다른 MCP 서버를 Code Mode MCP로 전환할 때의 체크리스트

동일한 패턴을 다른 내부/외부 MCP 서버에 적용할 때는 아래 순서를 따릅니다.

1. **`tools/list`를 `search` + `execute` 2개로 축소**하고 `capabilities.tools.listChanged`를 `false`로 고정합니다.
2. **도구 메타데이터 카탈로그 어댑터 작성**: 기존 도구 레지스트리(JSON Schema 포함)를 직렬화 가능한 `CodeModeCatalogSnapshot`으로 변환합니다.
3. **격리된 실행기 연결**: 호스트 런타임(Node/Bun)의 `vm` 대신 QuickJS WASM 또는 동급 메모리/스택/인터럽트 제한이 있는 샌드박스를 사용하고, 호스트 호출은 JSON 직렬화 경계 뒤로 숨깁니다.
4. **도메인 특수 계약 보존**: 기존 브리지가 제공하던 인자 검증, 권한 검사, 활동 콜백, 특수 반환 포맷(이미지, 스킬 인라인 등)을 `execute`의 호스트 브리지 콜백 내부로 이관합니다.
5. **보안 회귀 테스트 고정**: 호스트 전역 부재, `import` 차단, 무한루프 타임아웃, 스택 오버플로, `__proto__` 오염, 미정산 Promise, `AbortSignal` 취소를 테스트로 고정합니다.

---

## 7. 검증 및 라이브 디버깅 결과

### 7.1 자동화 테스트 및 게이트

```bash
# Antigravity Code Mode MCP + ACP 런타임 + CLI + 중단 이어가기 테스트 (29/29 PASS, 250 assertions)
bun --cwd=packages/coding-agent test \
  test/antigravity-mcp-bridge.test.ts \
  test/antigravity-acp-runtime.test.ts \
  test/antigravity-cli.test.ts \
  test/interrupted-continue.test.ts

# 전체 CI (Biome, tsgo, 스키마, 플러그인, UI/리브랜드 게이트)
bun run ci:check:full

# 워크플로우/리브랜드 필수 게이트
bun scripts/check-visible-definitions.ts
bun scripts/verify-g002-gates.ts
bun scripts/rebrand-inventory.ts --strict
```

주요 테스트 커버리지(`packages/coding-agent/test/antigravity-mcp-bridge.test.ts`):
- Bearer 토큰 인증(`401`), `GET` 거부(`405`), `initialize` 및 `tools/list` 2-도구 고정 검증
- `search` 3가지 모드(요약 / `query` 키워드 / QuickJS `code`)
- `execute` 다중 체이닝(`skill` + `ask` + `github_list_issues` + `readInternalUrl` + `chart_render`), 인자 변환, `<loaded-skill-instructions>` 자동 보존, 이미지 패스스루, 내부 오류 전파, 직접 도구명 호출 차단
- 51개 활성 도구 환경에서 `tools/list` 크기 `< 3.5 KB` 상수 유지 + 단일 `execute` 내 `search_tool_bm25` 동적 발견 → `skc.listTools()` → `ast_grep` 즉시 실행 + TS 문법 + top-level `await`/`return`
- 동적 도구 추가 후 다음 턴에서 ACP `sessionSeq` 유지(세션 재오픈 없음)
- QuickJS 샌드박스 보안 7종: 호스트 전역 부재, `import()` 차단, 무한루프 타임아웃, 무한재귀 스택 오버플로, 미정산 Promise 조기 실패, `__proto__` 무오염, `AbortSignal` 호스트 도구 취소 전파

### 7.2 실서버 라이브 E2E 디버깅 (`gemini-4-neon`)

실제 설치된 공식 Antigravity CLI(`Google AI Ultra`, 모델 `antigravity-acp/gemini-4-neon`)를 기동해 `AntigravityMcpBridge`와 연동 검증을 수행했습니다.

- Antigravity가 `skc` MCP 서버에서 `search`, `execute` 2개 정의만 로드함 확인
- `gemini-4-neon`이 `MCP Tool search` (`SKC:search(project_badge)`)로 스키마를 조회
- 이어서 단일 `MCP Tool execute` 호출 안에서 `SKC:project_badge({"tag":"neon-live"})`와 `SKC:readInternalUrl("skc://live-debug-check")`를 연속 실행
- 최종 응답에 두 결과를 모두 정확히 반환하며 `stopReason: "stop"`으로 정상 종료 확인
