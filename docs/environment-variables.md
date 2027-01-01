# Environment Variables (Current Runtime Reference)

This reference is derived from current code paths in:

- `packages/coding-agent/src/**`
- `packages/ai/src/**` (provider/auth resolution used by coding-agent)
- `packages/utils/src/**` and `packages/tui/src/**` where those vars directly affect coding-agent runtime

It documents only active behavior.

## Resolution model and precedence

Most runtime lookups use `$env` from `@sayknow-cli/utils` (`packages/utils/src/env.ts`).

`$env` loading order:

1. Existing process environment (`Bun.env`)
2. Project `.env` (`$PWD/.env`) for keys not already set, except the [names a project `.env` cannot set](#names-a-project-env-cannot-set)
3. Agent `.env` (`~/.skc/agent/.env`, respecting `SKC_CONFIG_DIR` / `SKC_CODING_AGENT_DIR`) for keys not already set
4. Config-root `.env` (`~/.skc/.env`, respecting `SKC_CONFIG_DIR`) for keys not already set
5. Home `.env` (`~/.env`) for keys not already set
6. Login shell rc files (`~/.zshenv`, `~/.zprofile`, `~/.zshrc`, `~/.bash_profile`, `~/.bashrc`) for keys not already set

Step 6 does not execute those files. Each is scanned line by line for literal `export NAME=value` or `NAME=value` assignments, and surrounding quotes are stripped. Values that are not literal are dropped rather than resolved: a command substitution such as `export FOO=$(...)` is discarded.

Because the scan is per line and has no notion of shell block structure, it does not reflect whether an assignment would actually run. An assignment nested in an `if` or a function body is read exactly like a top-level one, so a value you guarded behind something like `if [ -n "$CI" ]` in `~/.zshrc` still reaches `$env` unconditionally. Only assignments that do not start their own line — for example one packed after `case ... in` on the same line — are missed.

Keys are used exactly as written. A `PI_`-prefixed key in a `.env` file is not mirrored to its `SKC_` counterpart, or the reverse — where both spellings are accepted it is because the reading code asks for both names.

### Names a project `.env` cannot set

Some names choose which program runs, what code it loads, where SKC keeps its own files, or who receives a credential. SKC ignores these names in a project `.env`, `.env.local`, `.env.<NODE_ENV>`, and `.env.<NODE_ENV>.local`, both for itself and for the programs it starts. It does not print a message when it ignores one.

SKC also passes `SKC_PROJECT_ENV_ORIGIN` to the programs it starts. It lists the names a project `.env` supplied, each with a short digest of the value, so an SKC started from another directory does not take such a value for your own. You do not need to set it.

Set them in your shell instead. The files from steps 3 to 6 work too, except for `SKC_CODING_AGENT_DIR`, which must come from the shell.

| Group | Names |
| --- | --- |
| Certificate checks | `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` |
| Servers and tokens SKC trusts | `SKC_AUTH_BROKER_URL`, `SKC_AUTH_BROKER_TOKEN`, `SKC_RECALL_API_URL`, `GH_HOST`, `GITLAB_HOST`, `GITLAB_API_HOST`, `GITLAB_URI`, `GL_HOST`, `GLAB_*`, `SKC_BRIDGE_*`, `SKC_NOTIFICATIONS_TOKEN`, `SKC_TG_BOT_TOKEN`, `SKC_TG_CHAT_ID` |
| Commands SKC runs | `SKC_TMUX_COMMAND`, `SKC_PSMUX_COMMAND`, `SKC_OCTO_TMUX_COMMAND`, `SKC_OCTO_WORKER_COMMAND`, `SKC_SUBPROCESS_CMD`, `SKC_COMPILED`, `SKC_COORDINATOR_MCP_SESSION_COMMAND`, `SKC_SDK_SESSION_COMMAND`, `SKC_HARNESS_PROCESS_START_COMMAND`, `SKC_MANAGED_OWNER_COMMAND_JSON`, `SKC_ANTIGRAVITY_ACP_SERVER`, `SKC_SHELL_PREFIX`, `CLAUDE_CODE_SHELL_PREFIX` |
| Programs found by name | `SHELL`, `COMSPEC`, `EDITOR`, `VISUAL`, `BROWSER`, `PAGER`, `MANPAGER`, `LESSOPEN`, `LESSCLOSE`, `GH_PATH`, `GH_EDITOR`, `GH_BROWSER`, `GH_PAGER`, `SSH_ASKPASS`, `SUDO_ASKPASS`, `SSH_SK_PROVIDER`, `SSH_SK_HELPER`, `SSH_PKCS11_HELPER`, `DBUS_SESSION_BUS_ADDRESS`, `DEVELOPER_DIR`, `HOMEBREW_PREFIX`, `JAVA_HOME`, `VIRTUAL_ENV`, `CONDA_PREFIX` |
| Version managers and Cargo | `RUSTUP_*`, `ASDF_*`, `MISE_*`, `PYENV_*`, `RBENV_*`, `NODENV_*`, `GOENV_*`, `JENV_*`, `VOLTA_*`, `FNM_*`, `NVM_*`, `PROTO_HOME`, `GOROOT`, `GOTOOLCHAIN`, `CARGO`, `CARGO_HOME`, `RUSTC`, `RUSTDOC`, `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER`, `CARGO_BUILD_RUSTC*`, `CARGO_BUILD_RUSTDOC` |
| SKC and tool directories and files | `SKC_CODING_AGENT_DIR`, `SKC_CONFIG_DIR`, `SKC_AGENT_DIR`, `SKC_PACKAGE_DIR`, `SKC_AUTORESEARCH_DB_DIR`, `SKC_HARNESS_SOCKET_DIR`, `SKC_HARNESS_ROOT_REGISTRY_DIR`, `SKC_HARNESS_STATE_ROOT`, `SKC_OCTO_STATE_ROOT`, `SKC_NIGHT_HOME`, `SKC_LEARNED_KEYWORDS_PATH`, `SKC_SESSION_DAEMON_SOCKET`, `SKC_CRASH_DIAGNOSTICS_DIR`, `SKC_COORDINATOR_SESSION_STATE_FILE`, `SKC_COORDINATOR_SESSION_READINESS_FILE`, `SKC_TUI_WRITE_LOG`, `SKC_TUI_TERMINAL_DETACH_LOG`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_DIRS`, `XDG_DATA_DIRS`, `GH_CONFIG_DIR`, `GNUPGHOME` |
| git | `GIT_*` |
| Dynamic loader and OpenSSL | `LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`, `DYLD_*`, `GCONV_PATH`, `OPENSSL_CONF`, `OPENSSL_CONF_INCLUDE`, `OPENSSL_MODULES`, `OPENSSL_ENGINES` |
| Shell startup | `BASH_ENV`, `ZDOTDIR`, `FPATH`, `SHELLOPTS`, `BASHOPTS`, `PROMPT_COMMAND`, `PS0`, `PS1`, `PS2`, `PS3`, `PS4` |
| Bun and Node | `BUN_*` except `BUN_ENV` and `BUN_PUBLIC_*`, `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, `NODE_COMPILE_CACHE`, `npm_config_*` in any letter case |
| Python | `PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`, `PYTHONUSERBASE`, `PYTHONEXECUTABLE`, `PYTHONPLATLIBDIR`, `PYTHONPYCACHEPREFIX`, `PYTHONBREAKPOINT`, `PYTHONWARNINGS`, `PYTHONINSPECT` |
| Other languages | `PERL5OPT`, `PERL5LIB`, `PERL5DB`, `PERLLIB`, `RUBYOPT`, `RUBYLIB`, `LUA_INIT*`, `LUA_PATH*`, `LUA_CPATH*`, `PHPRC`, `PHP_INI_SCAN_DIR`, `ERL_AFLAGS`, `ERL_FLAGS`, `ERL_ZFLAGS`, `ELIXIR_ERL_OPTIONS`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`, `DOTNET_STARTUP_HOOKS`, `CORECLR_ENABLE_PROFILING`, `CORECLR_PROFILER*` |
| Tool options | `RIPGREP_CONFIG_PATH`, `TAR_OPTIONS`, `RSYNC_RSH`, `MAKEFLAGS`, `GNUMAKEFLAGS`, `MAKEFILES`, `GOFLAGS`, `GOPACKAGESDRIVER` |

SKC also ignores your shell's value for one of these names when the project file sets it to the same value, or to a value with `$`, a backtick, or a backslash escape in quotes. In those cases SKC cannot tell which of the two it received. A value from steps 3 to 6 is then used if there is one.

---

## 1) Model/provider authentication

These are consumed via `getEnvApiKey()` (`packages/ai/src/stream.ts`) unless noted otherwise.

### Core provider credentials

| Variable                        | Used for                                         | Required when                                                  | Notes / precedence                                                                                  |
| ------------------------------- | ------------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_OAUTH_TOKEN`         | Anthropic API auth                               | Using Anthropic with OAuth token auth                          | Takes precedence over `ANTHROPIC_API_KEY` for provider auth resolution                              |
| `ANTHROPIC_API_KEY`             | Anthropic API auth                               | Using Anthropic without OAuth token                            | Fallback after `ANTHROPIC_OAUTH_TOKEN`                                                              |
| `ANTHROPIC_FOUNDRY_API_KEY`     | Anthropic via Azure Foundry / enterprise gateway | `CLAUDE_CODE_USE_FOUNDRY` enabled                              | Takes precedence over `ANTHROPIC_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` when Foundry mode is enabled  |
| `OPENAI_API_KEY`                | OpenAI auth                                      | Using OpenAI-family providers without explicit apiKey argument | Used by OpenAI Completions/Responses providers                                                      |
| `GEMINI_API_KEY`                | Google Gemini auth                               | Using `google` provider models                                 | Primary key for Gemini provider mapping                                                             |
| `GOOGLE_API_KEY`                | Gemini image tool auth fallback                  | Using `gemini_image` tool without `GEMINI_API_KEY`             | Used by coding-agent image tool fallback path                                                       |
| `GROQ_API_KEY`                  | Groq auth                                        | Using Groq models                                              |                                                                                                     |
| `CEREBRAS_API_KEY`              | Cerebras auth                                    | Using Cerebras models                                          |                                                                                                     |
| `FIREWORKS_API_KEY`             | Fireworks auth                                   | Using Fireworks models                                         |                                                                                                     |
| `TOGETHER_API_KEY`              | Together auth                                    | Using `together` provider                                      |                                                                                                     |
| `HUGGINGFACE_HUB_TOKEN`         | Hugging Face auth                                | Using `huggingface` provider                                   | Primary Hugging Face token env var                                                                  |
| `HF_TOKEN`                      | Hugging Face auth                                | Using `huggingface` provider                                   | Fallback when `HUGGINGFACE_HUB_TOKEN` is unset                                                      |
| `SYNTHETIC_API_KEY`             | Synthetic auth                                   | Using Synthetic models                                         |                                                                                                     |
| `NVIDIA_API_KEY`                | NVIDIA auth                                      | Using `nvidia` provider                                        |                                                                                                     |
| `NANO_GPT_API_KEY`              | NanoGPT auth                                     | Using `nanogpt` provider                                       |                                                                                                     |
| `VENICE_API_KEY`                | Venice auth                                      | Using `venice` provider                                        |                                                                                                     |
| `LITELLM_API_KEY`               | LiteLLM auth                                     | Using `litellm` provider                                       | OpenAI-compatible LiteLLM proxy key                                                                 |
| `LM_STUDIO_API_KEY`             | LM Studio auth (optional)                        | Using `lm-studio` provider with authenticated hosts            | Local LM Studio usually runs without auth; any non-empty token works when a key is required         |
| `OMLX_API_KEY`                  | oMLX auth (optional)                             | Using `omlx` provider with authenticated hosts                 | Local oMLX usually runs without auth; any non-empty token works when a key is required              |
| `SGLANG_API_KEY`                | SGLang bearer-token auth (optional)              | Using `sglang` provider with authenticated hosts               | Credentialless implicit discovery is restricted to loopback                                        |
| `OLLAMA_API_KEY`                | Ollama auth (optional)                           | Using `ollama` provider with authenticated hosts               | Local Ollama usually runs without auth; any non-empty token works when a key is required            |
| `LLAMA_CPP_API_KEY`             | llama.cpp auth (optional)                        | Using `llama.cpp` provider with authenticated hosts            | Local llama.cpp usually runs without auth; any non-empty token works when a key is configured       |
| `XIAOMI_API_KEY`                | Xiaomi MiMo auth                                 | Using `xiaomi` provider                                        |                                                                                                     |
| `MOONSHOT_API_KEY`              | Moonshot auth                                    | Using `moonshot` provider                                      |                                                                                                     |
| `XAI_API_KEY`                   | xAI auth                                         | Using xAI models                                               |                                                                                                     |
| `OPENROUTER_API_KEY`            | OpenRouter auth                                  | Using OpenRouter models                                        | Also used by image tool when preferred/auto provider is OpenRouter                                  |
| `MISTRAL_API_KEY`               | Mistral auth                                     | Using Mistral models                                           |                                                                                                     |
| `ZAI_API_KEY`                   | z.ai auth                                        | Using z.ai models                                              | Also used by z.ai web search provider                                                               |
| `MINIMAX_API_KEY`               | MiniMax auth                                     | Using `minimax` provider                                       |                                                                                                     |
| `AZURE_OPENAI_API_KEY`          | Azure OpenAI auth                               | Using `azure-openai` / `azure-openai-responses` models         | Pair with `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME`                                   |
| `MINIMAX_CODE_API_KEY`          | MiniMax Code auth                                | Using `minimax-code` provider                                  |                                                                                                     |
| `MINIMAX_CODE_CN_API_KEY`       | MiniMax Code CN auth                             | Using `minimax-code-cn` provider                               |                                                                                                     |
| `OPENCODE_API_KEY`              | OpenCode auth                                    | Using `opencode-go` / `opencode-zen` models                    |                                                                                                     |
| `QIANFAN_API_KEY`               | Qianfan auth                                     | Using `qianfan` provider                                       |                                                                                                     |
| `QWEN_OAUTH_TOKEN`              | Qwen Portal auth                                 | Using `qwen-portal` with OAuth token                           | Takes precedence over `QWEN_PORTAL_API_KEY`                                                         |
| `QWEN_PORTAL_API_KEY`           | Qwen Portal auth                                 | Using `qwen-portal` with API key                               | Fallback after `QWEN_OAUTH_TOKEN`                                                                   |
| `ZENMUX_API_KEY`                | ZenMux auth                                      | Using `zenmux` provider                                        | Used for ZenMux OpenAI and Anthropic-compatible routes                                              |
| `OPENGATEWAY_API_KEY`           | OpenGateway (by Sionic AI) auth                  | Using `opengateway` provider                                  | OpenAI-compatible gateway; models discovered via `/v1/models`                                       |
| `BIZROUTER_API_KEY`             | BizRouter auth                                    | Using `bizrouter` provider                                    | Korean enterprise LLM gateway; OpenAI-compatible, models discovered via `/v1/models`                |
| `VLLM_API_KEY`                  | vLLM auth (optional)                             | Using `vllm` provider with authenticated or remote hosts       | Credentialless implicit discovery is restricted to loopback; remote hosts require a key             |
| `CURSOR_ACCESS_TOKEN`           | Cursor provider auth                             | Using Cursor provider                                          |                                                                                                     |
| `AI_GATEWAY_API_KEY`            | Vercel AI Gateway auth                           | Using `vercel-ai-gateway` provider                             |                                                                                                     |
| `CLOUDFLARE_AI_GATEWAY_API_KEY` | Cloudflare AI Gateway auth                       | Using `cloudflare-ai-gateway` provider                         | Base URL must be configured as `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic` |
| `ALIBABA_TOKEN_PLAN_API_KEY`    | Alibaba Token Plan auth                          | Using `alibaba-token-plan` provider                            |                                                                                                     |
| `DEEPSEEK_API_KEY`              | DeepSeek auth                                    | Using DeepSeek models                                          |                                                                                                     |
| `KILO_API_KEY`                  | Kilo auth                                        | Using Kilo models                                              |                                                                                                     |
| `OLLAMA_CLOUD_API_KEY`          | Ollama Cloud auth                                | Using `ollama-cloud` provider                                  |                                                                                                     |
| `GITLAB_TOKEN`                  | GitLab Duo auth                                  | Using `gitlab-duo` provider                                    |                                                                                                     |

### GitHub/Copilot token chains

| Variable               | Used for                                         | Chain                                                |
| ---------------------- | ------------------------------------------------ | ---------------------------------------------------- |
| `COPILOT_GITHUB_TOKEN` | GitHub Copilot provider auth                     | `COPILOT_GITHUB_TOKEN` → `GH_TOKEN` → `GITHUB_TOKEN` |
| `GH_TOKEN`             | Copilot fallback; GitHub API auth in web scraper | In web scraper: `GITHUB_TOKEN` → `GH_TOKEN`          |
| `GITHUB_TOKEN`         | Copilot fallback; GitHub API auth in web scraper | In web scraper: checked before `GH_TOKEN`            |

### Auth broker / auth gateway (remote credential vault)

When the broker is enabled, the local SQLite credential store is bypassed and all OAuth refresh / access tokens live on the broker host. See [`auth-broker-gateway.md`](./auth-broker-gateway.md) for the full protocol, CLI surface, and 5-min/15-s usage cache layering.

| Variable                | Used for                                                                                          | Required when                                                                                                          | Notes / precedence                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SKC_AUTH_BROKER_URL`   | Base URL of the remote auth-broker (e.g. `https://broker.tailnet:8765`); selects broker mode      | Resolving credentials through a broker; also required by `skc auth-gateway serve` (the gateway is itself a broker client) | Wins over `auth.broker.url` in `config.yml`. When set with no resolvable token, `resolveAuthBrokerConfig()` hard-errors instead of falling back to local SQLite.                                    |
| `SKC_AUTH_BROKER_TOKEN` | Bearer token sent on every broker endpoint except `/v1/healthz`                                   | `SKC_AUTH_BROKER_URL` is set and no token is available from `auth.broker.token` or `<config-dir>/auth-broker.token`     | Resolution: this env → `auth.broker.token` (`$ENV_NAME` indirection supported) → `<config-dir>/auth-broker.token` (mode `0600`). `<config-dir>` is `~/.skc/` (respecting `SKC_CONFIG_DIR`).         |

The gateway has no dedicated env vars — it inherits `SKC_AUTH_BROKER_*`. Its own inbound bearer token lives at `<config-dir>/auth-gateway.token` and is managed via `skc auth-gateway token`.

### Multi-account credential ranking

When more than one OAuth credential is stored for the same provider (e.g. several Anthropic accounts), `AuthStorage` ranks them at session start to pick which one serves the session. The strategy is the `auth.credentialRankingMode` setting (Settings → Providers → Multi-Account Order); this env var overrides it per machine.

| Variable                      | Used for                                          | Required when  | Notes / precedence                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SKC_CREDENTIAL_RANKING_MODE` | Multi-account OAuth credential selection strategy | Never (opt-in) | Overrides `auth.credentialRankingMode`. `balanced` (default) prefers the least-drained account (spreads load, keeps burst headroom). `earliest-reset` prefers the soonest-to-reset non-blocked account (earliest-expiry-first) so perishable tumbling-window quota (e.g. Claude 5h/7d) is drained before reset. Unset/unknown → the setting. Only affects session-start ranking; blocked/exhausted accounts still sort last. |

---

## 2) Provider-specific runtime configuration

### Anthropic Foundry Gateway (Azure / enterprise proxy)

When `CLAUDE_CODE_USE_FOUNDRY` is enabled, Anthropic requests switch to Foundry mode:

- Base URL resolves from `FOUNDRY_BASE_URL` (fallback remains model/default base URL if unset).
- API key resolution for provider `anthropic` becomes:
  `ANTHROPIC_FOUNDRY_API_KEY` → `ANTHROPIC_OAUTH_TOKEN` → `ANTHROPIC_API_KEY`.
- `ANTHROPIC_CUSTOM_HEADERS` is parsed as comma/newline-separated `key: value` pairs and merged into request headers.
- TLS client/server material can be injected from env values:
  `NODE_EXTRA_CA_CERTS`, `CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`.
  Each accepts either:
  - a filesystem path to PEM content, or
  - inline PEM (including escaped `\n` sequences).

| Variable                    | Value type                                     | Behavior                                                                      |
| --------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `CLAUDE_CODE_USE_FOUNDRY`   | Boolean-like string (`1`, `true`, `yes`, `on`) | Enables Foundry mode for Anthropic provider                                   |
| `FOUNDRY_BASE_URL`          | URL string                                     | Anthropic endpoint base URL in Foundry mode                                   |
| `ANTHROPIC_FOUNDRY_API_KEY` | Token string                                   | Used for `Authorization: Bearer <token>`                                      |
| `ANTHROPIC_CUSTOM_HEADERS`  | Header list string                             | Extra headers; format `header-a: value, header-b: value` or newline-separated |
| `NODE_EXTRA_CA_CERTS`       | PEM path or inline PEM                         | Extra CA chain for server certificate validation                              |
| `CLAUDE_CODE_CLIENT_CERT`   | PEM path or inline PEM                         | mTLS client certificate                                                       |
| `CLAUDE_CODE_CLIENT_KEY`    | PEM path or inline PEM                         | mTLS client private key (must be paired with cert)                            |

### Claude Code client version

Anthropic OAuth requests sign `claude-cli/<version>` and the billing header's `cc_version` with the latest published Claude Code release: the higher of Anthropic's `latest` native-installer channel and the `@anthropic-ai/claude-code` npm dist-tag. The lookup runs in the background at most every 6 hours, is cached at `~/.skc/cache/claude-code-version.json`, and never blocks a request; until it succeeds (or when offline) the bundled floor in `packages/ai/src/providers/claude-code-version.ts` is used, and the signed version never drops below that floor.

| Variable | Default / behavior |
| --- | --- |
| `SKC_CLAUDE_CODE_VERSION` (`SKC_CLAUDE_CODE_VERSION`) | Unset: auto-resolve as above. Exact `X.Y.Z`: sign with that version and skip the network lookup. Other values are ignored. |

### Amazon Bedrock

| Variable                                                                        | Default / behavior                                                                            |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `AWS_REGION`                                                                    | Primary region source                                                                         |
| `AWS_DEFAULT_REGION`                                                            | Fallback if `AWS_REGION` unset                                                                |
| `AWS_PROFILE`                                                                   | Enables named profile auth path                                                               |
| `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`                                   | Enables IAM key auth path                                                                     |
| `AWS_BEARER_TOKEN_BEDROCK`                                                      | Enables bearer token auth path                                                                |
| `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` / `AWS_CONTAINER_CREDENTIALS_FULL_URI` | Enables ECS task credential path                                                              |
| `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN`                                  | Enables web identity auth path                                                                |
| `AWS_BEDROCK_SKIP_AUTH`                                                         | If `1`, injects dummy credentials (proxy/non-auth scenarios)                                  |
| `AWS_BEDROCK_FORCE_HTTP1`                                                       | If `1`, forces Node HTTP/1 request handler                                                    |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`                                      | Routes Bedrock runtime and AWS SSO credential calls through the configured proxy using HTTP/1 |
| `NO_PROXY`                                                                      | Excludes matching hosts from proxy routing when a proxy variable is configured                |

Region fallback in provider code: `options.region` → `AWS_REGION` → `AWS_DEFAULT_REGION` → `us-east-1`.

Credential fallback order is static env (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` plus optional `AWS_SESSION_TOKEN`), named profile / SSO / `credential_process`, then EC2 IMDSv2. `models.yml` Bedrock entries use `api: bedrock-converse-stream` and do not require `apiKey` or `apiKeyEnv` because the provider signs requests from this AWS chain.

### Azure OpenAI Responses

| Variable                           | Default / behavior                                                          |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `AZURE_OPENAI_API_KEY`             | Required unless API key passed as option                                    |
| `AZURE_OPENAI_API_VERSION`         | Default `v1`                                                                |
| `AZURE_OPENAI_BASE_URL`            | Direct base URL override                                                    |
| `AZURE_OPENAI_RESOURCE_NAME`       | Used to construct base URL: `https://<resource>.openai.azure.com/openai/v1` |
| `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` | Optional mapping string: `modelId=deploymentName,model2=deployment2`        |

Base URL resolution: option `azureBaseUrl` → env `AZURE_OPENAI_BASE_URL` → option/env resource name → `model.baseUrl`.

### Model provider base URL overrides

Built-in model provider base URLs resolve with this precedence:

1. `models.yml` / model config provider `baseUrl`
2. provider-specific base URL environment variable
3. bundled provider default

When SKC installs a Python package on its own, for example for speech-to-text, it ignores `PIP_*` and `UV_*` from a project `.env`. Commands you or the agent run still receive them.

SKC ignores a base URL from a project `.env`, because the provider's key is sent to that address. This includes `OLLAMA_BASE_URL`, `LLAMA_CPP_BASE_URL`, `LM_STUDIO_BASE_URL`, `OMLX_BASE_URL`, `SGLANG_BASE_URL`, `VLLM_BASE_URL`, and `ZCODE_PLAN_ANTHROPIC_BASE_URL`. Set it in your shell or in a file from steps 3 to 6 of the [loading order](#resolution-model-and-precedence) instead.

Supported aliases:

| Provider | Variables |
| --- | --- |
| OpenAI | `OPENAI_BASE_URL` |
| Anthropic | `ANTHROPIC_BASE_URL` |
| Google Gemini | `GOOGLE_BASE_URL`, `GEMINI_BASE_URL` |
| Google Antigravity | `GOOGLE_ANTIGRAVITY_BASE_URL`, then `GOOGLE_BASE_URL`, then `GEMINI_BASE_URL` |
| Google Gemini CLI | `GOOGLE_GEMINI_CLI_BASE_URL`, then `GOOGLE_BASE_URL`, then `GEMINI_BASE_URL` |
| Google Vertex | `GOOGLE_VERTEX_BASE_URL`, then `GOOGLE_BASE_URL`, then `GEMINI_BASE_URL` |
| Any provider id | derived `<PROVIDER_ID>_BASE_URL`, uppercased with non-alphanumerics converted to `_` (for example `my-proxy` → `MY_PROXY_BASE_URL`) |

OpenAI-compatible proxy note: the built-in `openai` provider keeps its bundled API transport (`openai-responses`). Setting `OPENAI_BASE_URL` changes the host but still calls `<baseUrl>/responses`. If your proxy only supports Chat Completions, configure a custom `models.yml` provider with `api: openai-completions` instead of using the built-in OpenAI provider override:

```yaml
providers:
  openai-compatible:
    baseUrl: https://proxy.example.com/v1
    apiKey: OPENAI_API_KEY
    api: openai-completions
    models:
      - id: gpt-4o
        name: GPT-4o via proxy
        api: openai-completions
```

For OpenRouter traffic, SKC explicitly sends `User-Agent: Sayknow-CLI/<package version>` plus OpenRouter attribution headers. For the built-in OpenAI Responses transport and generic OpenAI-compatible Chat Completions transport, SKC passes model/provider headers through the OpenAI JavaScript SDK and does not set a SKC user-agent unless the provider-specific code adds one.

### OpenAI-compatible proxy provider config

For OpenAI-compatible proxies that only implement Chat Completions, prefer a custom `models.yml` provider over `OPENAI_BASE_URL`:

```yaml
providers:
  openai-compatible:
    baseUrl: https://proxy.example.com/v1
    apiKeyEnv: OPENAI_API_KEY
    api: openai-completions
    auth: apiKey
    headers:
      User-Agent: curl/8.7.1
    models:
      - id: gpt-4o
        name: GPT-4o via proxy
        reasoning: false
        input: [text]
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
```

`models.yml` is strict: unsupported provider/model keys fail validation before the provider request is dispatched.

### SKC workflow bridge commands

`skc blueprint`, `skc sonar`, and `skc state` are private runtime bridge commands. They require `SKC_RUNTIME_BINARY` (or legacy `SKC_LEGACY_RUNTIME_BINARY`) to point at the private runtime executable; public bundled workflow use remains through `/skill:blueprint` and `/skill:sonar` inside a SKC session.

| Variable | Behavior |
| --- | --- |
| `SKC_RUNTIME_BINARY` | Private runtime bridge binary for `skc blueprint`, `skc sonar`, and `skc state` |
| `SKC_LEGACY_RUNTIME_BINARY` | Legacy fallback bridge binary name |

### Interactive `--tmux` startup and scroll/mouse profile

`skc --tmux` launches the interactive TUI inside a fresh SKC-managed tmux session. Plain `skc --tmux` does not auto-attach a scoped managed session from the same project/branch; use an explicit resume path such as `skc --tmux --continue`, `skc --tmux --resume`, or `skc session attach <session>` when you intend to continue existing tmux context. Older-version sessions are not auto-attached after upgrades. When SKC creates a session it applies a profile that is **scoped to the SKC session only** (it never runs `set -g` / global tmux options), including:

- `mouse on` — enables tmux copy-mode scrolling when SKC mouse support is disabled.
- `set-clipboard on` and a readable copy-mode `mode-style`.
- SKC ownership/identity tags (`@skc-profile`, version, branch/project markers).

This profile is applied on macOS, Linux, WSL (Linux), and native Windows when a compatible tmux provider is available. It is applied **only to sessions SKC itself creates**. If you start tmux yourself and then run `skc` inside it, SKC leaves your tmux configuration untouched. SKC's own mouse support is disabled by default, so the host terminal or tmux retains wheel and selection behavior. Add `set -g mouse on` to your own `~/.tmux.conf` when you want tmux copy-mode scrolling.

Set `mouse.enabled: true` to let SKC capture the wheel for virtual session scrolling (three rows per notch, not a full page). When SKC owns mouse input, dragging across rendered text highlights the selection and copies it to the system clipboard on release.

| Variable | Behavior |
| --- | --- |
| `SKC_LAUNCH_POLICY` | Launch policy for `--tmux` startup: `tmux` (default) or `direct` (skip the tmux session) |
| `SKC_TMUX_SESSION` | Explicit tmux session name override for `--tmux` startup. Use a unique value (for example `SKC_TMUX_SESSION=skc-fresh-$(date +%s) skc --tmux`) to force a fresh named session. |
| `SKC_TMUX_COMMAND` | tmux binary/name override for every SKC tmux flow (`SKC_OCTO_TMUX_COMMAND` is honored as an Octo-path alias). This is not a shell command line; include only the executable path/name, not flags. |
| `SKC_TMUX_PROFILE` | Set `0`/`false`/`off` to apply only the required ownership tags and skip the scroll/mouse/clipboard profile |
| `SKC_MOUSE` | Set `0`/`false`/`off` to skip the managed profile's tmux `mouse on`; this does not disable SKC's own mouse support |
| `SKC_PSMUX_COMMAND` | Identifies a psmux wrapper for Windows alias resolution. The value must resolve to the same executable identity as the selected `tmux` command; unresolved or conflicting evidence fails closed. |
| `SKC_PSMUX_DETECTION` | Set `0`/`false`/`off` to skip banner-based psmux detection. Executable-name and alias-identity safety checks still apply. |
| `SKC_PSMUX_FORCE_DETECT` | Set `1`/`true`/`on` to re-probe the multiplexer on every call instead of caching the per-process verdict. |

#### Windows psmux support

On native Windows, [psmux](https://github.com/psmux/psmux) is the supported tmux-compatible multiplexer for `skc --tmux`, `skc session`, and `skc octo`. Psmux may be installed as `psmux.exe` or through its `tmux.exe` / `pmux.exe` aliases; the same guidance applies when `SKC_TMUX_COMMAND` is left at the default `tmux` but the executable on PATH is actually psmux.

Detection runs once per process: SKC walks `psmux`, then `pmux`, then `tmux` on Windows PATH, picks the first binary that resolves, and probes it with `<binary> -V`. The probe verdict is cached for the lifetime of the process. The cached verdict keys off the resolved binary path, so renaming or installing a different binary in the same PATH slot still gets re-probed on next launch.

The probe matches the `psmux` and `pmux` substrings in the version banner. If psmux is installed under a custom wrapper that hides the version banner, set `SKC_PSMUX_COMMAND` to that wrapper path so the multiplexer is treated as psmux without a probe. To turn detection off entirely (for example to debug a non-psmux Windows tmux port), set `SKC_PSMUX_DETECTION=off`.

Native Windows `skc --tmux` builds a real PowerShell-encoded plan when psmux is on PATH: `pwsh -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ...` invokes skc inside a psmux-managed session, the same ownership-tag (`@skc-profile`) and project/branch/session-identity markers round-trip via `set-option` / `show-options` / `list-sessions -F`, and `skc octo` spawns worker panes via `split-window` against the same psmux session. Worker commands are emitted with PowerShell-safe `$env:VAR = 'value';` assignments so psmux's ConPTY panes inherit `SKC_OCTO_*` correctly.

The `mouse`, `set-clipboard`, and `mode-style` UX profile options are filtered out of the emitted profile when the resolved multiplexer is psmux because psmux historically does not round-trip those keys; the `@skc-profile` ownership tag and the branch / project / session identity markers are still emitted because those are the ones that gate `skc session` and `skc octo`. If you want the full UX profile on Windows, set `SKC_TMUX_COMMAND=tmux` against a real tmux binary (via WSL or a separate install).

#### Windows psmux namespace boundary

psmux follows tmux-style server semantics: `new-session -c <path>`, `new-window -c <path>`, and SKC's `skc --tmux` cwd only choose the start directory for the session/window/pane. They do **not** create a per-project server namespace. psmux server isolation uses the tmux-compatible global flag `-L <namespace>`.

SKC does not currently expose a supported `SKC_TMUX_NAMESPACE` runtime knob or parse flags from `SKC_TMUX_COMMAND`. Do not set `SKC_TMUX_COMMAND="psmux -L my-project"`; SKC treats the value as one executable path/name. Runtime `-L` support requires a structured tmux command resolver so launch, `skc session`, and `skc octo` all target the same namespace. Until that exists, manage psmux namespaces explicitly outside SKC (for example by starting `psmux -L <namespace>` yourself before `skc --tmux` and letting SKC attach) and treat them as unsupported for SKC ownership-tag/Octo guarantees.

#### WSL / Windows Terminal scrolling

SKC's SGR mouse support is disabled by default, so tmux or Windows Terminal retains wheel ownership. In a SKC-managed tmux session, the default profile's `mouse on` enters tmux copy-mode and scrolls pane history.

Set `mouse.enabled: true` to make the wheel scroll SKC's virtual session viewport three rows at a time, including inside `skc --tmux`. PageUp/PageDown page the visible transcript lane, moving by its height minus one row. Set `SKC_MOUSE=off` as well as leaving SKC mouse support disabled to skip tmux mouse capture and let Windows Terminal handle its native scrollback. Keyboard fallback for tmux copy-mode remains `Ctrl-b [`, followed by `PgUp`/arrows; press `q` to exit.

### Octo tmux backend, dry-run, and state paths

`skc octo ...` starts tmux worker panes from the current tmux-backed leader session. Start that leader with `skc --tmux` first; `skc octo` intentionally does not create or attach the leader session itself.

`skc octo ... --dry-run --json` creates the same machine-readable state tree as an Octo launch without starting tmux panes. By default that state is written under `<cwd>/.skc/_session-{sessionid}/state/octo/<octo-name>/`; treat it as ephemeral smoke-test/review state. Do not commit generated `.skc/_session-*/state/octo` contents. Remove the generated octo directory after a dry-run when the harness no longer needs it.

| Variable | Behavior |
| --- | --- |
| `SKC_OCTO_STATE_ROOT` | Overrides the Octo state root (default `<cwd>/.skc/_session-{sessionid}/state/octo`) |
| `SKC_OCTO_TMUX_COMMAND` | tmux binary/command override for octo launch |
| `SKC_OCTO_WORKER_COMMAND` | Worker SKC command override |
| `SKC_OCTO_WORKER_CLI` | Octo worker CLI selector; accepted values are `auto` or `skc` |
| `SKC_OCTO_WORKER_CLI_MAP` | Comma-separated worker CLI selector map; entries must be `auto` or `skc` |

### Hermes MCP bridge

`skc mcp-serve coordinator` exposes a SKC-native outward MCP bridge for Hermes-style coordinators. `skc mcp-serve hermes` is a compatibility alias for the same bridge. The bridge is read-only by default and fails closed until roots and mutation classes are explicitly configured.

Coordinator MCP currently exposes durable polling/await tools, not push subscriptions. Consume `skc_coordinator_read_coordination_status`, `skc_coordinator_read_turn`, or bounded `skc_coordinator_await_turn` for state changes.

| Variable | Behavior |
| --- | --- |
| `SKC_COORDINATOR_MCP_WORKDIR_ROOTS` | Required allowlist for workdir and artifact paths. `skc setup hermes` renders absolute normalized paths joined with the platform path delimiter (`:` on POSIX, `;` on Windows). The bridge parser also accepts commas, semicolons, and newlines for legacy manual configs. |
| `SKC_COORDINATOR_MCP_MUTATIONS` | Enables mutating tool classes as a comma-separated list (`sessions`, `questions`, `reports`) or `all`. `sessions` covers session startup, prompt delivery, durable turn journal updates, queue, and force operations. Per-call `allow_mutation: true` is still required. |
| `SKC_COORDINATOR_MCP_ARTIFACT_BYTE_CAP` | Max bytes returned by artifact reads (default `65536`, capped at `1048576`). The value must be plain decimal digits (surrounding whitespace is ignored); anything else, such as `64KB`, `1e6`, or `0`, falls back to the default. |
| `SKC_COORDINATOR_MCP_SESSION_IDLE_TTL_MS` | Idle time in milliseconds before the coordinator reaps an idle coordinator-created session (never a registered resident session) (default `1800000`, 30 minutes; values below `60000` are raised to `60000`). Plain decimal digits only; anything else falls back to the default. |
| `SKC_COORDINATOR_MCP_SESSION_SWEEP_INTERVAL_MS` | Interval in milliseconds between idle-session sweeps (default `300000`, 5 minutes; values below `30000` are raised to `30000`, and values above `2147483647`, the longest timer delay, are lowered to it). Plain decimal digits only; anything else falls back to the default. |
| `SKC_COORDINATOR_MCP_STATE_ROOT` | Bridge coordination state root (default `<cwd>/.skc/state/coordinator-mcp`). |
| `SKC_COORDINATOR_MCP_PROFILE` | Optional profile namespace for session/question/report state. Missing scope never widens to global session enumeration. |
| `SKC_COORDINATOR_MCP_REPO` | Optional repo namespace for session/question/report state. Missing scope never widens to global session enumeration. |
| `SKC_COORDINATOR_MCP_SESSION_COMMAND` | SKC-compatible command used by mutating session startup to launch a detached tmux session. `skc setup hermes` renders this to `skc --worktree` by default so Hermes-installed configs start real SKC work in a SKC-managed worktree while preserving SKC project/session resume identity. Explicit values are preserved as user intent. When manually omitted, mutating session startup fails closed unless a service adapter is injected. |
| `SKC_COORDINATOR_MCP_SETUP_MANAGED_BY` | Marker written by `skc setup hermes` for safe managed config updates. |
| `SKC_COORDINATOR_MCP_SETUP_SCHEMA_VERSION` | Managed setup schema version written by `skc setup hermes`. |
| `SKC_COORDINATOR_MCP_SETUP_SIGNATURE` | Deterministic managed setup signature used to detect safe updates versus unmanaged conflicts. |

### Google account OAuth

Set `GOOGLE_CLOUD_PROJECT` (or `GOOGLE_CLOUD_PROJECT_ID` if the first is unset) to the project ID associated with your Google account's Code Assist access. Set it in the shell before starting SKC, then run `/login google-gemini-cli` in SKC. For a broker-managed login, run `skc auth-broker login google-gemini-cli` where the variable is set.

Antigravity OAuth also passes the configured project to Google, but still requires Antigravity access for that account. Neither OAuth route requires `GEMINI_API_KEY`; the key is a separate option for the `google` provider.

### Google Vertex AI

| Variable                         | Required?                      | Notes                                                                                                                     |
| -------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `GOOGLE_CLOUD_PROJECT`           | Yes (unless passed in options) | Fallback: `GCLOUD_PROJECT`                                                                                                |
| `GCLOUD_PROJECT`                 | Fallback                       | Used as alternate project ID source                                                                                       |
| `GOOGLE_CLOUD_LOCATION`          | Yes (unless passed in options) | No default in provider                                                                                                    |
| `GOOGLE_CLOUD_API_KEY`           | Conditional                    | Direct Vertex API-key auth; otherwise ADC fallback can authenticate when project and location are set                     |
| `GOOGLE_APPLICATION_CREDENTIALS` | Conditional                    | If set, file must exist; otherwise ADC fallback path is checked (`~/.config/gcloud/application_default_credentials.json`) |

### Kimi

| Variable               | Default / behavior                                       |
| ---------------------- | -------------------------------------------------------- |
| `KIMI_CODE_OAUTH_HOST` | Primary OAuth host override                              |
| `KIMI_OAUTH_HOST`      | Fallback OAuth host override                             |
| `KIMI_CODE_BASE_URL`   | Overrides Kimi usage endpoint base URL (`usage/kimi.ts`) |

OAuth host chain: `KIMI_CODE_OAUTH_HOST` → `KIMI_OAUTH_HOST` → `https://auth.kimi.com`.

### Gemini CLI compatibility

| Variable                   | Default / behavior                                              |
| -------------------------- | --------------------------------------------------------------- |
| `SKC_AI_GEMINI_CLI_VERSION` | Overrides Gemini CLI user-agent version tag (`0.35.3` if unset) |

### OpenAI code provider responses (feature/debug controls)

| Variable                             | Behavior                                             |
| ------------------------------------ | ---------------------------------------------------- |
| `SKC_OPENAI_CODE_DEBUG`                     | `1`/`true` enables OpenAI code provider debug logging      |
| `SKC_OPENAI_CODE_WEBSOCKET`                 | `1`/`true` enables websocket transport preference    |
| `SKC_OPENAI_CODE_WEBSOCKET_V2`              | `1`/`true` enables websocket v2 path                 |
| `SKC_OPENAI_CODE_WEBSOCKET_IDLE_TIMEOUT_MS` | Positive integer override (default 300000)           |
| `SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET`    | Non-negative integer override (default 5)            |
| `SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS`  | Positive integer base backoff override (default 500) |
| `SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS`   | Positive integer stream idle timeout override (also applies to Anthropic). Unset: 120s generally, 300s for local providers and loopback/LAN endpoints, 600s for Anthropic long-reasoning gaps. `0` disables. |

### Cursor provider debug

| Variable           | Behavior                                                                 |
| ------------------ | ------------------------------------------------------------------------ |
| `DEBUG_CURSOR`     | Enables provider debug logs; `2`/`verbose` for detailed payload snippets |
| `DEBUG_CURSOR_LOG` | Optional file path for JSONL debug log output                            |

### Prompt cache compatibility switch

| Variable             | Behavior                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `SKC_CACHE_RETENTION` | If `long`, enables long retention where supported (`anthropic`, `openai-responses`, Bedrock retention resolution); any other value forces `short`. The Anthropic provider already defaults to `long` (1h) when unset, so this is mainly an opt-out (`short`) or a way to extend long retention to other providers. |

---

## 3) Web search subsystem

### Search provider credentials

| Variable                                            | Used by                                                       |
| --------------------------------------------------- | ------------------------------------------------------------- |
| `EXA_API_KEY`                                       | Exa search provider                         |
| `BRAVE_API_KEY`                                     | Brave search provider                                         |
| `PERPLEXITY_API_KEY`                                | Perplexity search provider API-key mode                       |
| `PERPLEXITY_COOKIES`                                | Perplexity cookie-auth search mode                            |
| `TAVILY_API_KEY`                                    | Tavily search provider                                        |
| `ZAI_API_KEY`                                       | z.ai search provider (also checks stored OAuth in `agent.db`) |
| `OPENAI_API_KEY` / OpenAI code OAuth in DB                | OpenAI code search provider availability/auth                       |
| `SKC_OPENAI_CODE_WEB_SEARCH_MODEL`                         | OpenAI code search provider model override                          |
| `MOONSHOT_SEARCH_API_KEY` / `KIMI_SEARCH_API_KEY`   | Kimi/Moonshot search provider env auth                        |
| `MOONSHOT_SEARCH_BASE_URL` / `KIMI_SEARCH_BASE_URL` | Kimi/Moonshot search endpoint override                        |
| `KAGI_API_KEY`                                      | Kagi search provider                                          |
| `JINA_API_KEY`                                      | Jina search provider                                          |
| `PARALLEL_API_KEY`                                  | Parallel search provider                                      |
| `SEARXNG_ENDPOINT`, `SEARXNG_TOKEN`                 | SearXNG endpoint and optional bearer token                    |
| `SEARXNG_BASIC_USERNAME`, `SEARXNG_BASIC_PASSWORD`  | SearXNG HTTP Basic Auth credentials                           |

Codex web search prefers `gpt-6.1-sol`, then `gpt-6-luna`, intersected with the current account's subscription model discovery using the existing `fetchCodexModels` helper (`GET /codex/models`, with its supported `/models` alternative). It does not use bundled model presence or a merged discovery cache as evidence of account availability. Legacy GPT-5 defaults are removed. Unavailable discovery or no advertised preferred candidate produces a provider error before search; there is no unadvertised or arbitrary model fallback. Known unsupported-model HTTP 400 errors advance only to the next advertised preferred candidate.

Both preferred models have hosted web-search metadata in the [upstream Codex catalog](https://github.com/openai/codex/blob/091008729d5572712ac08964a9602eb71cf31428/codex-rs/models-manager/models.json). Subscription discovery establishes current model advertisement, not acceptance of SKC's exact `/codex/responses` search payload; account and workspace restrictions still apply. `SKC_OPENAI_CODE_WEB_SEARCH_MODEL` (ahead of legacy `SKC_OPENAI_CODE_WEB_SEARCH_MODEL`) is an explicit override: it bypasses discovery and is sent once without model fallback.

SearXNG also reads the equivalent `searxng.endpoint`, `searxng.token`, `searxng.basicUsername`, and `searxng.basicPassword` settings from `~/.skc/agent/config.yml`; environment variables are fallbacks.

### Anthropic web search auth chain

Anthropic web search uses `findAnthropicAuth()` from `packages/ai/src/utils/anthropic-auth.ts` in this order:

1. `ANTHROPIC_SEARCH_API_KEY` (+ optional `ANTHROPIC_SEARCH_BASE_URL`)
2. `ANTHROPIC_FOUNDRY_API_KEY` when `CLAUDE_CODE_USE_FOUNDRY` is enabled
3. Anthropic OAuth credentials from `agent.db` (must not expire within 5-minute buffer)
4. Anthropic API-key credentials from `agent.db`
5. Generic Anthropic env fallback: provider key (`ANTHROPIC_FOUNDRY_API_KEY` in Foundry mode, otherwise `ANTHROPIC_OAUTH_TOKEN`/`ANTHROPIC_API_KEY`) + optional `ANTHROPIC_BASE_URL` (`FOUNDRY_BASE_URL` when Foundry mode is enabled)

Related vars:

| Variable                    | Default / behavior                                   |
| --------------------------- | ---------------------------------------------------- |
| `ANTHROPIC_SEARCH_API_KEY`  | Highest-priority explicit search key                 |
| `ANTHROPIC_SEARCH_BASE_URL` | Defaults to `https://api.anthropic.com` when omitted |
| `ANTHROPIC_SEARCH_MODEL`    | Defaults to `anthropic-model-haiku-4-5`                       |
| `ANTHROPIC_BASE_URL`        | Generic fallback base URL for tier-4 auth path       |

### Perplexity OAuth flow behavior flag

| Variable            | Behavior                                                                        |
| ------------------- | ------------------------------------------------------------------------------- |
| `SKC_AUTH_NO_BORROW` | If set, disables macOS native-app token borrowing path in Perplexity login flow |

---

## 4) Python tooling and kernel runtime

| Variable                  | Default / behavior                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `SKC_PY`                   | Eval backend override: `0`/`bash`=JavaScript only, `1`/`py`=Python only, `mix`/`both`=both; invalid values ignored |
| `SKC_PYTHON_SKIP_CHECK`    | If `1`, skips Python interpreter availability checks (subprocess runner still starts on demand)                     |
| `SKC_PYTHON_INTEGRATION`   | If `1`, opts gated integration tests in (e.g. `python-runner.integration.test.ts`) into running against real Python |
| `SKC_PYTHON_IPC_TRACE`     | If `1`, logs NDJSON frames exchanged with the Python runner subprocess                                              |
| `VIRTUAL_ENV`             | Highest-priority venv path for Python runtime resolution                                                            |

Extra conditional behavior:

- If `BUN_ENV=test` or `NODE_ENV=test`, Python availability checks are treated as OK and warming is skipped.
- Python env filtering denies common API keys and allows safe base vars + `LC_`, `XDG_`, `SKC_` prefixes.
- `skc lab` keeps its Python environment outside the project, in `~/.skc/lab-python-env/`, with one folder per workspace.

---

## 5) Agent/runtime behavior toggles

| Variable                     | Default / behavior                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `SKC_SMOL_MODEL`              | Ephemeral model-role override for `smol` (CLI `--smol` takes precedence)                           |
| `SKC_SLOW_MODEL`              | Ephemeral model-role override for `slow` (CLI `--slow` takes precedence)                           |
| `SKC_PLAN_MODEL`              | Ephemeral model-role override for `plan` (CLI `--plan` takes precedence)                           |
| `SKC_NO_TITLE`                | If set (any non-empty value), disables auto session title generation on first user message         |
| `NULL_PROMPT`                | If `true`, system prompt builder returns empty string                                              |
| `SKC_BLOCKED_AGENT`           | Blocks a specific subagent type in task tool                                                       |
| `SKC_SUBPROCESS_CMD`          | Overrides subagent spawn command (`skc` / `skc.cmd` resolution bypass)                             |
| `SKC_TASK_MAX_OUTPUT_BYTES`   | Max captured output bytes per subagent (default `500000`)                                          |
| `SKC_TASK_MAX_OUTPUT_LINES`   | Max captured output lines per subagent (default `5000`)                                            |
| `SKC_TIMING`                  | If set (any non-empty value), prints a hierarchical timing-span tree to **stderr** via `logger.printTimings()`. In interactive mode the tree prints once the agent is ready (before the TUI starts); in print mode it prints after the whole prompt batch completes. Print-mode prompts are wrapped in `print:prompt:initial` / `print:prompt:next` spans so each user message shows up as its own row. `SKC_TIMING=x` exits the process with code 0 right after printing in interactive mode (use to measure cold startup only). `SKC_TIMING=full` lists every module-load entry instead of just the top N. |
| `SKC_PACKAGE_DIR`             | Overrides package asset base dir resolution (docs/examples/changelog path lookup)                  |
| `SKC_DISABLE_LSPMUX`          | If `1`, disables lspmux detection/integration and forces direct LSP server spawning                |
| `SKC_RPC_EMIT_TITLE`          | Boolean-like flag enabling title events in RPC mode                                                |
| `SMITHERY_URL`               | Smithery web URL override (default `https://smithery.ai`)                                          |
| `SMITHERY_API_URL`           | Smithery API base URL override (default `https://api.smithery.ai`)                                 |
| `PUPPETEER_EXECUTABLE_PATH`  | Browser tool Chromium executable override                                                          |
| `LM_STUDIO_BASE_URL`         | Default implicit LM Studio discovery base URL override (`http://127.0.0.1:1234/v1` if unset)       |
| `OMLX_BASE_URL`              | Default implicit oMLX discovery base URL (`http://127.0.0.1:8080/v1` if unset); only HTTP(S) loopback URLs without userinfo/query/fragment are accepted |
| `SGLANG_BASE_URL`            | Trusted SGLang discovery base URL (`http://127.0.0.1:30000/v1` if unset); requires canonical HTTP(S) without userinfo/query/fragment, and credentialless implicit discovery is loopback-only |
| `VLLM_BASE_URL`              | Trusted vLLM discovery base URL (`http://127.0.0.1:8000/v1` if unset); requires canonical HTTP(S) without userinfo/query/fragment, and credentialless implicit discovery is loopback-only |
| `OLLAMA_BASE_URL`            | Default implicit Ollama discovery base URL override (`http://127.0.0.1:11434` if unset)            |
| `LLAMA_CPP_BASE_URL`         | Default implicit Llama.cpp discovery base URL override (`http://127.0.0.1:8080` if unset)          |
| `SKC_LOCAL_DISCOVERY_TIMEOUT_MS` | Positive integer timeout in ms for local/LAN model discovery probes (default `1500` on loopback, `3000` on LAN/remote; clamped to `100`–`60000`) |
| `SKC_OLLAMA_NUM_CTX`         | Positive integer default `options.num_ctx` for native `ollama-chat` requests (overridden by `OllamaChatOptions.numCtx` and `compat.numCtx`; ignored for `ollama-cloud`) |
| `SKC_OLLAMA_KEEP_ALIVE`      | Default `keep_alive` duration (e.g. `10m`, `0`, `-1`) for native `ollama-chat` requests (overridden by `OllamaChatOptions.keepAlive` and `compat.keepAlive`; ignored for `ollama-cloud`) |
| `SKC_EDIT_VARIANT`            | Forces edit tool variant when valid (`patch`, `replace`, `hashline`, `atom`, `vim`, `apply_patch`) |
| `SKC_FORCE_IMAGE_PROTOCOL`    | Forces supported image protocol (`kitty`, `iterm2`/`iterm`, `sixel`, `none`) where used            |
| `SKC_ALLOW_SIXEL_PASSTHROUGH` | Allows SIXEL passthrough when `SKC_FORCE_IMAGE_PROTOCOL=sixel`                                      |
| `SKC_NO_PTY`                  | If `1`, disables interactive PTY path for bash tool                                                |

`SKC_NO_PTY` is also set internally when CLI `--no-pty` is used.

---

## 6) Storage and config root paths

These are consumed via `@sayknow-cli/utils/dirs` and affect where coding-agent stores data.

| Variable              | Default / behavior                                                            |
| --------------------- | ----------------------------------------------------------------------------- |
| `SKC_CONFIG_DIR`       | Config root dirname under home (default `.skc`)                               |
| `SKC_CODING_AGENT_DIR` | Full override for agent directory (default `~/<SKC_CONFIG_DIR or .skc>/agent`) |
| `PWD`                 | Used when matching canonical current working directory in path helpers        |

---

## 7) Shell/tool execution environment

(From `packages/utils/src/procmgr.ts` and coding-agent bash tool integration.)

| Variable                   | Behavior                                                                       |
| -------------------------- | ------------------------------------------------------------------------------ |
| `SKC_BASH_NO_LOGIN`         | Disables login-shell mode; shell args become `['-c']` instead of `['-l','-c']` |
| `SKC_BASH_NO_LOGIN`          | Legacy alias fallback for `SKC_BASH_NO_LOGIN`                                  |
| `CLAUDE_BASH_NO_LOGIN`      | Legacy alias fallback for `SKC_BASH_NO_LOGIN`                                  |
| `SKC_SHELL_PREFIX`           | Optional command prefix wrapper                                                |
| `CLAUDE_CODE_SHELL_PREFIX`  | Legacy alias fallback for `SKC_SHELL_PREFIX`                                    |
| `VISUAL`                   | Preferred external editor command                                              |
| `EDITOR`                   | Fallback external editor command                                               |

Current implementation: `SKC_BASH_NO_LOGIN` is resolved first, then the `SKC_BASH_NO_LOGIN` and `CLAUDE_BASH_NO_LOGIN` aliases above. It is boolean-like: only `1`/`Y`/`TRUE`/`YES`/`ON` (case-insensitive) enable it, so an explicit `SKC_BASH_NO_LOGIN=0` keeps the login shell even when a legacy alias is truthy. The spawned shell no longer injects `CI`; an inherited `CI` is passed through unchanged. The shell prefix is read from `SKC_SHELL_PREFIX`/`CLAUDE_CODE_SHELL_PREFIX` only; `SKC_SHELL_PREFIX` is not currently honored.

---

## 8) UI/theme/session detection (auto-detected env)

These are read as runtime signals; they are usually set by the terminal/OS rather than manually configured.

| Variable                                                                                                           | Used for                                                  |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `COLORTERM`, `TERM`, `WT_SESSION`                                                                                  | Color capability detection (theme color mode)             |
| `COLORFGBG`                                                                                                        | Terminal background light/dark auto-detection             |
| `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `TERMINAL_EMULATOR`                                                        | Terminal identity in system prompt/context                |
| `KDE_FULL_SESSION`, `XDG_CURRENT_DESKTOP`, `DESKTOP_SESSION`, `XDG_SESSION_DESKTOP`, `GDMSESSION`, `WINDOWMANAGER` | Desktop/window-manager detection in system prompt/context |
| `KITTY_WINDOW_ID`, `TMUX_PANE`, `TERM_SESSION_ID`, `WT_SESSION`                                                    | Stable per-terminal session breadcrumb IDs                |
| `SHELL`, `ComSpec`, `TERM_PROGRAM`, `TERM`                                                                         | System info diagnostics                                   |
| `APPDATA`, `XDG_CONFIG_HOME`                                                                                       | lspmux config path resolution                             |
| `HOME`                                                                                                             | Path shortening in command UI                         |

---

## 9) TUI runtime flags (shared package, affects coding-agent UX)

| Variable                  | Behavior                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `SKC_NOTIFICATIONS`        | `off` / `0` / `false` suppress desktop notifications                                  |
| `SKC_TUI_WRITE_LOG`        | If set, logs TUI writes to file                                                       |
| `SKC_HARDWARE_CURSOR`      | If `1`, enables hardware cursor mode                                                  |
| `SKC_CLEAR_ON_SHRINK`      | If `1`, clears empty rows when content shrinks                                        |
| `SKC_DEBUG_REDRAW`         | If `1`, enables redraw debug logging                                                  |
| `SKC_TUI_DEBUG`            | If `1`, enables deep TUI debug dump path                                              |
| `SKC_FORCE_IMAGE_PROTOCOL` | Forces terminal image protocol detection (`kitty`, `iterm2`/`iterm`, `sixel`, `none`) |
| `SKC_TUI_KEYBOARD_PROTOCOL` | Enhanced keyboard input (Kitty keyboard protocol + xterm modifyOtherKeys). Enabled by default; set `0` / `false` to leave the keyboard in its default mode. Use this when a terminal (e.g. Android Termius) breaks IME/Hangul composition while these enhanced modes are active. |

---

## 10) Commit generation controls

| Variable                  | Behavior                                                            |
| ------------------------- | ------------------------------------------------------------------- |
| `SKC_COMMIT_TEST_FALLBACK` | If `true` (case-insensitive), force commit fallback generation path |
| `SKC_COMMIT_NO_FALLBACK`   | If `true`, disables fallback when agent returns no proposal         |
| `SKC_COMMIT_MAP_REDUCE`    | If `false`, disables map-reduce commit analysis path                |
| `DEBUG`                   | If set, commit agent error stack traces are printed                 |

---

## 11) ACP permission handling

| Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `SKC_ACP_PERMISSION_MODE` | `prompt`, `auto`, `always-allow` | `prompt` | Controls whether ACP tool calls use the client's permission prompt or the SDK allow policy. `auto` and `always-allow` both allow gated tool calls without prompting. Invalid values fail safely to `prompt`. |

ACP client metadata at `_meta.skc.permissionHandling` takes precedence when the client supplies that field; the process environment is the fallback. JetBrains Air custom agents can set the fallback per agent in `acp.json`:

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

Use `always-allow` only for workspaces and tool configurations you trust. It removes the approval boundary for gated shell, monitor, eval, delete, and move operations. Changes apply to newly launched ACP agent processes.
SKC does not expose a separate ACP `--yolo` flag.

See [External control readiness](./external-control-readiness.md#jetbrains-air-custom-agent) for the Air setup flow.

---

## 12) Removed ingress modes

`--mode rpc`, `--mode rpc-ui`, and `--mode bridge` are no longer wired into the
CLI; the [SDK machine interface](./sdk.md) is the canonical external bus. The
retired legacy RPC title-emission variable is not runtime configuration. The
bridge protocol surface itself remains in-tree as dormant machinery (see
section 13) and keeps its configuration contract until it is either re-exposed
or removed.

---

## 13) Bridge surface configuration (dormant)

Consumed by `packages/coding-agent/src/modes/bridge/*`. The bridge surface is
retained in-tree but is not currently reachable through a CLI mode. When
launched, it is **secure-by-default**: it refuses to start without TLS and a
bearer token, and the default endpoint matrix fail-closes session events,
commands, controller ownership, UI responses, host tool results, and host URI
results. See `docs/bridge.md` for protocol details.

| Variable | Required | Default | Behavior |
| --- | --- | --- | --- |
| `SKC_BRIDGE_TOKEN` | Yes | — | Bearer token required on authenticated endpoints. **Secret — never commit.** |
| `SKC_BRIDGE_TLS_CERT` | Yes | — | Path to the TLS certificate (PEM). Startup fails closed if cert/key are missing (TLS is mandatory, including loopback). |
| `SKC_BRIDGE_TLS_KEY` | Yes | — | Path to the TLS private key (PEM). **Secret — never commit; `chmod 600`.** |
| `SKC_BRIDGE_HOST` | No | `127.0.0.1` | Bind hostname. |
| `SKC_BRIDGE_PORT` | No | `4077` | Bind port (1–65535). |
| `SKC_BRIDGE_SCOPES` | No | `prompt` | Parsed for dormant command-surface compatibility. Valid scopes: `prompt`, `control`, `bash`, `export`, `session`, `model`, `message:read`, `host_tools`, `host_uri`, `admin`. The default endpoint matrix still advertises no accepted scopes and rejects commands before scope checks. |

Local development with a self-signed certificate must add the local CA to the
client trust store; there is no plaintext or certificate-verification-bypass mode.

---

## Security-sensitive variables

Treat these as secrets; do not log or commit them:

- Provider/API keys and OAuth/bearer credentials (all `*_API_KEY`, `*_TOKEN`, OAuth access/refresh tokens)
- Cloud credentials (`AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS` path may expose service-account material)
- Search/provider auth vars (`EXA_API_KEY`, `BRAVE_API_KEY`, `PERPLEXITY_API_KEY`, Anthropic search keys)
- Foundry mTLS material (`CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`, `NODE_EXTRA_CA_CERTS` when it points to private CA bundles)

Python runtime also explicitly strips many common key vars before spawning kernel subprocesses (`packages/coding-agent/src/eval/py/runtime.ts`).
