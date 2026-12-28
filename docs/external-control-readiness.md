# External control surface readiness

This document classifies every public SKC surface that an external controller, bot, editor, or harness can use to drive `skc`. It is intentionally narrower than the generic bot guide: it states what is ready today, what is only editor/client-oriented, and what remains experimental.

## Readiness matrix

| Surface | Current readiness | Primary command | Use when | Do not use when | Provider-independent smoke path |
| --- | --- | --- | --- | --- | --- |
| Coordinator MCP | Preferred multi-session bot/control-plane surface. | `skc mcp-serve coordinator` | A controller needs to start/register SKC sessions, send bounded turns, answer questions, read artifacts, and write durable status reports across one or more repo/worktree lanes. | The controller only needs one embedded subprocess and can own stdio directly. | `skc mcp-serve coordinator --check --json`; `packages/coding-agent/test/coordinator-mcp.test.ts`; `packages/coding-agent/test/setup-cli.test.ts`. |
| RPC stdio | Removed. | None: `skc` rejects `--mode rpc` and `--mode rpc-ui`. | Never. Use the SDK WebSocket ([`docs/sdk.md`](sdk.md)) for a live session, or `skc --print --mode json` for one prompt. | Always. | None. |
| ACP mode | Editor/ACP client surface with tested protocol initialization, session lifecycle, client-owned MCP, file/terminal client bridges, permission routing, and stdout hygiene. | `skc --mode acp` or `skc acp` | An editor or ACP-compatible client wants to drive SKC through the Agent Client Protocol over stdio. | A bot needs a generic multi-session control plane; use Coordinator MCP instead. | `packages/coding-agent/test/acp-initialize-conformance.test.ts`; `packages/coding-agent/test/acp-stdout-hygiene.test.ts`; `packages/coding-agent/test/acp-lazy-startup.test.ts`; `packages/coding-agent/test/acp-mcp-isolation.test.ts`; `packages/coding-agent/test/read-acp-fs.test.ts`; `packages/coding-agent/test/write-acp-fs.test.ts`; `packages/coding-agent/test/bash-acp-terminal.test.ts`. |
| Bridge HTTPS | Removed. | None: `skc` rejects `--mode bridge`. | Never. Use Coordinator MCP or the SDK WebSocket. | Always. | None. |

## Surface details

### Interactive Google Antigravity session

On macOS, install the official CLI with `brew install --cask antigravity-cli`, then choose **Google Antigravity (ACP)** from `/login` (or run `/login antigravity-acp`) in a local SKC terminal. No wrapper or environment variable is needed for a supported Homebrew installation. Signing in registers the `antigravity-acp` provider with the models offered to your account's session, switches the active SKC model to the session's default model, and, when your settings are writable, saves it as your persistent default. Use `/model` to switch models and `/logout` to sign out. Unlike the standalone session below, this provider can reach SKC session tools through a local MCP bridge, and `providers.antigravityYolo` (on by default) auto-approves Antigravity tool permission prompts, subject to SKC's planning restrictions; turn it off to be asked. This is not the legacy `google-antigravity` OAuth provider, which `/login` no longer offers; `/logout` still lists previously stored legacy credentials.

Alternatively, download the Google Antigravity archive for your platform from the [ACP Registry](https://agentclientprotocol.com/get-started/registry), verify its SHA-256, and extract it into a trusted directory outside your workspace. Set `SKC_ANTIGRAVITY_ACP_SERVER` to the absolute path of the standalone ACP server before starting SKC. This explicit override takes precedence and requires a POSIX path with no symbolic links or group- or world-writable ancestors. Supply it from a trusted shell, not project configuration. When running directly from source with Bun, pass `--no-env-file`.

The standalone command is a different path from `/login`. It opens a separate `agy>` prompt:

```sh
skc antigravity --server /absolute/path/to/agy_acp_server.par
```

On Windows, pass the archive's `agy_acp_server.exe` instead (the `SKC_ANTIGRAVITY_ACP_SERVER` override for `/login` is POSIX-only). Complete the server's Google sign-in in the browser, then use `/models` to see the models offered for that session, `/model <id>` to select one, and `/exit` to return to your shell. Only models offered by your account's session can be selected. This standalone command is a local, single-user session; it does not add a model to SKC's regular picker, change SKC's active or default model, or enable use from RPC, workflows, or scheduled jobs. No Gemini API key or SKC token is handed to the server. The server owns its login and runs as your local user, not in a sandbox; SKC declines its ACP permission requests and does not expose its filesystem, terminal, or MCP tools to the server.

### Standalone TUI and MCP inheritance

Normal standalone SKC (`skc`, `skc --tmux`, and print-mode prompts) does not inherit Claude Code, Codex, Cursor, Gemini, Windsurf, or other tools' MCP servers as a public startup contract. It also does not expose a supported standalone-TUI setting that automatically imports arbitrary MCP servers for the model. See [Standalone SKC MCP support](./standalone-mcp.md) for the user-facing boundary and workarounds.

### Coordinator MCP

Coordinator MCP is the default answer for external bot and orchestration integrations. It exposes a transport-level MCP tool contract for session discovery, managed session start, visible tmux registration, prompt delivery, bounded turn waiting, structured question answering, artifact reads, and explicit completion/failure/cancellation reports.
It also exposes high-level `skc_delegate_plan` / `skc_delegate_execute` / `skc_delegate_octo` tools so a host can delegate a whole SKC workflow (blueprint/voyage/octo) in one call and consume the durable turn result. The canonical sayknow-cli plugin bundles under `plugins/` and `skc setup claude|codex|hermes` package this surface with fail-closed defaults (workdir-scoped roots, mutations off until opt-in). Claude Code is installable through its generated local marketplace; Codex artifacts are preview-only until a versioned Codex local marketplace smoke proves install and runtime activation.

### JetBrains Air custom agent

Add SKC through Air's **Add Custom Agent** action, then configure the Air-managed `acp.json`. With only `["acp"]`, Air shows SKC's existing model list. Add `--mpreset <id>` only when the Air model selector should show the available SKC preset list and create new sessions with that preset.

The following example starts the `opus-codex` model preset and allows tool calls without permission prompts:

```json
{
  "agent_servers": {
    "Sayknow-Local-Opus": {
      "command": "/absolute/path/to/skc",
      "args": ["acp", "--mpreset", "opus-codex"],
      "env": {
        "SKC_ACP_PERMISSION_MODE": "always-allow"
      }
    }
  }
}
```

`always-allow` gives the agent permission to execute gated tools, including shell commands, without an Air approval prompt. Omit `SKC_ACP_PERMISSION_MODE` or set it to `prompt` when manual approval is required. Start a new Air task after changing `acp.json`; restart Air if it reuses an already-running agent process.

Air supplies MCP servers through ACP session requests. SKC accepts client-supplied stdio, HTTP, and SSE definitions for new sessions and offline resume. Do not add `--mcp-config` to the ACP command: that CLI option is intentionally unsupported for broker-backed ACP. A live session's MCP configuration is immutable; close or resume the offline session to change it.

Air-created Git worktrees are supported because each ACP request's absolute `cwd` becomes the session workspace. Additional ACP workspace roots are not currently supported and are rejected instead of being advertised.

Session title and update metadata are advisory state for the active ACP process. Text, thought, tool-call, and tool-result history is replayed on load, but historical binary image bytes are not replayed.

See [Environment Variables](./environment-variables.md#11-acp-permission-handling) for supported values and precedence.

## Verification references

- Ready as the preferred generic external-controller control plane.
- Provider-independent contract checks exist for server metadata, tool discovery, read-only defaults, mutation gates, setup rendering, and dry-run lifecycle behavior.
- It is not a provider/model contract. Live model execution remains the operator's environment-specific smoke.

Primary references:

- `docs/bot-integration.md`
- `docs/hermes-mcp-bridge.md`
- `packages/coding-agent/src/coordinator/contract.ts`
- `packages/coding-agent/src/coordinator-mcp/server.ts`

### Removed: RPC stdio and Bridge HTTPS

`--mode rpc`, `--mode rpc-ui`, and `--mode bridge` were removed, and there is no compatibility mode. The protocol code and its tests are still in the repository, but no `skc` command starts them, so the Python client in `python/skc-rpc` and the client in `packages/bridge-client` have nothing to connect to. See the [external controller guide](./bot-integration.md) for what replaced them.

### ACP mode

ACP mode runs SKC as an Agent Client Protocol server over stdio. It is useful for editor-style clients that own the ACP transport and want session creation, session load/fork/resume/close metadata, prompt handling, client-provided MCP servers, permission prompts, editor file reads/writes, terminal-backed bash, and elicitation support.

Readiness claim:

- ACP is implemented and covered for current editor/client contracts: initialize conformance, agent capability advertisement, lazy startup, stdout JSON-RPC hygiene, client-owned MCP isolation, event mapping, file bridge routing, terminal routing, and permission routing.
- ACP is not the preferred bot control-plane surface. It is not positioned as a multi-session external bot coordinator, and it does not replace Coordinator MCP reports/artifacts/turn state.
- A real prompt still depends on the selected provider/model credentials, so required PR smokes should stay on provider-independent initialize, lifecycle, bridge, and mapper tests.

Current entrypoints:

```sh
skc --mode acp
# equivalent ACP subcommand for ACP clients that prefer command-style launch
skc acp
```

Primary references:

- `packages/coding-agent/src/commands/acp.ts`
- `packages/coding-agent/src/modes/acp/acp-mode.ts`
- `packages/coding-agent/src/modes/acp/acp-agent.ts`
- `packages/coding-agent/src/modes/acp/acp-client-bridge.ts`
- `packages/coding-agent/src/modes/acp/acp-event-mapper.ts`

## PR smoke checklist

For external-control PRs, use this provider-independent checklist before any optional live provider smoke:

1. **Docs-to-code alignment:** the readiness matrix still matches CLI mode parsing, MCP command registration, ACP command registration, and ACP tests.
2. **Coordinator MCP:** `skc mcp-serve coordinator --check --json` still reports the coordinator server and tool list, and focused MCP tests pass without provider credentials.
3. **ACP mode:** initialize/stdout or conformance tests prove the ACP JSON-RPC entrypoint and capability advertisement without a real provider key.
4. **Local leak audit:** deliverable docs/tests must not contain private profile names, user-home paths, callback artifact paths, local proxy names, terminal app names, or private launch wrappers.

Optional live smokes are useful diagnostics for one operator's model/profile/network setup, but they must not be required for PR readiness unless the PR explicitly changes live provider behavior.
