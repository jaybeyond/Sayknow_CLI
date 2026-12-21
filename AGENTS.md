# Sayknow-CLI Agent Contract

Sayknow-CLI (`skc`) is this repository's coding-agent implementation. Treat this file as the repo-local operating contract for contributors and automated agents working in this tree.

## Repository & remote policy

- `origin` (`jaybeyond/Sayknow_CLI`) is the sole canonical repository for syncing, branching, testing, and releasing.
- External reference repositories (including `Yeachan-Heo/gajae-code`) are **reference-only**: never treat them as an upstream sync/merge source, never pull/merge their commits or trees into this repo, and never push reference branches, tags, or raw upstream code to GitHub (`origin`).
- Retain legally required MIT copyright/attribution notices in `LICENSE` and `NOTICE.md` for prior referenced lineage, without presenting Sayknow-CLI as a synced mirror.

## Public workflow surface

SKC intentionally exposes exactly four default workflow skills. Do not add, document, install, or route to additional default workflow definitions without an explicit product decision and gate update. SKC also bundles exactly four source-defined task role agents for delegation; these are not workflow skills and are not committed repo-visible `.skc` defaults.

| Workflow skill | Purpose | Bundled source file |
| --- | --- | --- |
| `sonar` | Socratic requirements interview; writes approved specs under `.skc/specs/`. | `packages/coding-agent/src/defaults/skc/skills/sonar/SKILL.md` |
| `blueprint` | Consensus planning and approval gate; writes plans under `.skc/plans/`. | `packages/coding-agent/src/defaults/skc/skills/blueprint/SKILL.md` |
| `voyage` | Durable multi-goal execution ledger under `.skc/_session-*/voyage/`. | `packages/coding-agent/src/defaults/skc/skills/voyage/SKILL.md` |
| `octo` | Tmux-backed parallel execution using `.skc/_session-*/state/octo/`. | `packages/coding-agent/src/defaults/skc/skills/octo/SKILL.md` |

| Role agent | Purpose | Bundled source file |
| --- | --- | --- |
| `executor` | Bounded implementation/fix/refactor tasks. | `packages/coding-agent/src/prompts/agents/executor.md` |
| `architect` | Read-only architecture and code-review lane. | `packages/coding-agent/src/prompts/agents/architect.md` |
| `planner` | Read-only sequencing and handoff planning lane. | `packages/coding-agent/src/prompts/agents/planner.md` |
| `critic` | Read-only plan critique and actionability review. | `packages/coding-agent/src/prompts/agents/critic.md` |

Rules:
- Bundled default workflow skills load from `packages/coding-agent/src/defaults/skc/skills`.
- Bundled role agents load from `packages/coding-agent/src/prompts/agents`.
- `architect`, `planner`, and `critic` remain read-only for product files, but may use their restricted `bash` tool only for sanctioned workflow CLI persistence (`skc blueprint --write ...`), SKC workflow state read/write/contract commands (`skc state ...`), and read-only git inspection (`git status`, `git log`, `git show`, `git diff`, `git blame`, `git rev-parse`, `git ls-files`); the bash tool blocks arbitrary env overrides, direct handoffs, state clears, artifact file-path ingestion, mutating git commands (`git commit`, `git push`, `git reset`, `git checkout`, `git branch -D`, `git config`, ...), and all other command shapes for those role agents, allowing only `SKC_BLUEPRINT_ARTIFACT` for `skc blueprint --write ... --artifact-env SKC_BLUEPRINT_ARTIFACT`.
- Do not commit repo-visible `.skc` default definitions; runtime user/project `.skc` discovery remains supported for local overrides and installed configs.
- Runtime state, plans, specs, and workflow ledgers belong under `.skc/`.
- Preserve upstream attribution in source comments/docs where appropriate, but public commands, paths, and examples must use `skc` and `.skc`.
- Workflow IDs are the public names `sonar`, `blueprint`, `voyage`, and `octo` everywhere (commands, state paths, settings keys, env vars, wire values). There are no aliases for retired names.
- Keep source-bundled workflow skills and role agents in sync with tests/gates; do not rely on committed `.skc` copies.

## Workflow routing

Use the smallest workflow that satisfies the request:

1. Direct implementation for clear, low-risk edits.
2. `sonar` when intent, scope, or acceptance criteria are ambiguous.
3. `blueprint` when requirements are clear enough to plan but architecture, sequencing, or verification needs consensus.
4. `voyage` when work should be split into durable goals with an auditable ledger.
5. `octo` when approved work benefits from parallel workers.

Do not execute implementation from `sonar` or `blueprint` unless the user explicitly approves execution. Planning artifacts must remain `pending approval` until that approval exists.

Subagent await timeouts are observation windows, not failure signals. Do not cancel a subagent merely because `subagent await` timed out; inspect/list, continue independent work, and cancel only when the subagent has actually failed, gone off-track, or become unrecoverably wrong.

## Repository focus

This repo contains multiple packages, but `packages/coding-agent/` is the primary product surface. Unless otherwise specified, assume work refers to that package.

When the user says "agent" or asks why the agent behaves a certain way, they mean the coding-agent CLI implementation, not the assistant currently editing the repo.

| Package | Description |
| --- | --- |
| `packages/ai` | Multi-provider LLM client with streaming support |
| `packages/agent` | Agent runtime with tool calling and state management |
| `packages/coding-agent` | Main SKC CLI application |
| `packages/tui` | Terminal UI library with differential rendering |
| `packages/natives` | Native text/image/grep bindings |
| `packages/stats` | Local observability dashboard (`skc stats`) |
| `packages/utils` | Shared utilities |
| `crates/skc-natives` | Rust native helpers |

## Code quality

- No `any` unless absolutely necessary.
- Never use `ReturnType<>`; write the actual type name.
- No inline imports: no `await import()`, no `import("pkg").Type`, no dynamic type imports. Use top-level imports.
- Check `node_modules` for external API types instead of guessing.
- Prefer `export * from "./module"` in barrel files. If star exports create ambiguity, remove the redundant path.
- Use ES `#private` fields. Do not use `private`, `protected`, or `public` on fields/methods except constructor parameter properties where TypeScript requires it.
- Use `Promise.withResolvers()` instead of `new Promise((resolve, reject) => ...)`.
- Prompts live in static `.md` files imported with `with { type: "text" }`; do not build prompts inline in code.
- Never edit `packages/ai/src/models.json` directly. Change generator/descriptors/resolvers and regenerate with `bun --cwd=packages/ai run generate-models`.

## Bun and filesystem conventions

Prefer Bun APIs where they are cleaner:

| Operation | Use | Avoid |
| --- | --- | --- |
| File read/write | `Bun.file()`, `Bun.write()` | `readFileSync`, `writeFileSync` |
| Spawn simple commands | Bun Shell (`$\`cmd\``) | `child_process` |
| Sleep | `Bun.sleep(ms)` | timeout promises |
| JSON5/JSONL | `Bun.JSON5`, `Bun.JSONL` | ad-hoc parsers |
| String width/wrap | `Bun.stringWidth`, `Bun.wrapAnsi` | custom ANSI wrapping |

Use namespace imports for Node modules:

```ts
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
```

Use `node:fs/promises` for directory operations. Avoid redundant parent-directory creation before `Bun.write()`.

## Worker scripts

Spawn workers with the compile-safe hybrid pattern:

```ts
import { isCompiledBinary } from "@sayknow-cli/pi-utils";

const worker = isCompiledBinary()
	? new Worker("./packages/<pkg>/src/<worker>.ts", { type: "module" })
	: new Worker(new URL("./<worker>.ts", import.meta.url).href, { type: "module" });
```

Every worker entry must also be listed as an extra compile entrypoint in `packages/coding-agent/scripts/build-binary.ts`. Validate new worker paths with the relevant smoke test; `skc --smoke-test` covers the stats sync worker.

## Logging and TUI safety

Do not use `console.log`, `console.warn`, or `console.error` in `packages/coding-agent/`; it corrupts TUI rendering. Use the centralized logger from `@sayknow-cli/pi-utils`.

All text displayed in tool renderers must be sanitized:
- tabs to spaces via `replaceTabs()`
- truncation via `truncateToWidth()` / `ui.truncate()` and shared limits
- home paths shortened via `shortenPath()`
- previews bounded by shared preview constants

Apply sanitization to success, error, diff, and streaming render paths.

## UI design and visual QA

For frontend UI, web, dashboard, mobile-web, animation, visual-polish, and faux product UI work, invoke `stageshow` first, then the matching bundled UI skill, before writing or reviewing that surface. The skills are compiled into SKC (`packages/coding-agent/src/defaults/skc/ui-skills`); users do not install them. They are not a fifth public workflow — the four workflows remain `sonar`, `blueprint`, `voyage`, and `octo`.

| Skill | Use when |
| --- | --- |
| `stageshow` | **Mandatory first for every frontend task** (design center): the one idea, five failures, craft/framing/motion/verify bar for real UI; the full workflow and kit for faux product UI |
| `emil-design-eng` | General UI/UX craft, component polish, animation decisions |
| `animate` | Building new motion |
| `review-animations` | Reviewing existing motion |
| `improve-animations` | Auditing a codebase's motion and producing plans |
| `find-animation-opportunities` | Finding places that should (or should not) animate |
| `pick-ui-library` | Choosing a frontend library instead of hand-rolling |
| `prototype` | Building several genuinely different UI variants |
| `mobile-native` | Making a web app feel native on a phone |
| `ask-sonner` | Working with Sonner toasts |
| `appllama-app-design-skill` | Building native Expo / React Native app screens |
| `react-bits` | Animated React components (text/background/cursor effects) from the React Bits registry |
| `apple-design` | Apple-style motion, materials, and gesture UI |
| `animation-vocabulary` | Naming a motion effect |
| `impeccable` | Steering and evaluating a design: `polish`, `bolder`, `quieter`, `distill`, `typeset`, `colorize`, `layout`, `clarify`, `harden`, `adapt`, `critique`, `audit` (engine-free subset; the detector engine is not bundled) |
| `motionsites-web-builder` | Landing pages, marketing sites, cinematic hero sections, Lovable/Bolt/v0 build prompts (MIT workflow and references; technique recipes read on demand from the pinned upstream commit) |
| `unslop` | A screen that looks AI-generated or vibecoded: audit the signs, set a direction, fix in nine passes (CC BY 4.0; scripts and reference images read from the pinned upstream commit) |
| `antislop` | The antislop rule filter: purpose test, R-01 to R-40, Delivery Gate; loads `antislop-ui` and `antislop-human` with it |
| `antislop-ui` / `antislop-human` / `antislop-layoutmobile` / `antislop-copywriting` | antislop depth for visuals, accessibility and contrast, responsive reflow, and interface copy (each loads the `antislop` core) |
| `gemini-frontend-design` | Gemini-4-tuned website/web-app layout, color, 3-size typography, and hero craft from `google-gemini/demolab` (Apache-2.0; companion under `stageshow`) |
| `givemotion` | Programmatic HTML/CSS/JS-to-MP4 motion graphics, promos, explainers, animated charts, and vertical clips via `npx givemotion` (`givemotion/givemotion`, MIT) |
| `stylegallery` | Layout patterns, spatial recipes, responsive shells, design terminology, platform comparisons, and art direction briefs via `npx stylegallery` or bundled catalog/guide (`changeroa/StyleGallery`, MIT / CC BY 4.0) |

Some frontend skills are routed to but deliberately **not** bundled, because their license permits using the content while forbidding redistribution of the collection. Add them to a project once with `skc setup ui-skills` (`--check` to audit, `--force` to reinstall); SKC also installs on demand mid-task when a matching prompt arrives and the skill is absent.

| Skill | Source | Lands in |
| --- | --- | --- |
| `transitions-dev` | [Jakubantalik/transitions.dev](https://github.com/Jakubantalik/transitions.dev) | `<project>/.agents/skills/` |

Installs run upstream's own publisher CLI; SKC never republishes the payload. Do not vendor those payloads into `defaults/skc/ui-skills`; only redistributable skill sources (MIT, Apache-2.0, or CC BY 4.0 with the credit kept and SKC changes listed in `NOTICE.md`) belong there.

For Sayknow-CLI's own TUI/dashboard visual QA process, also follow [`docs/ui-design-visual-qa.md`](docs/ui-design-visual-qa.md): pre-implementation workflow branch, first-party `DESIGN.md`, component showcase/state harness, and fresh full-surface visual evidence. Do not copy raw third-party design corpora into product `DESIGN.md`.

## Security review

For a security review or audit, a vulnerability check, or a fix for a security issue in the user's code, invoke the bundled `security-review` skill before reviewing or fixing. It is compiled into SKC (`packages/coding-agent/src/defaults/skc/security-skills`); users do not install it. It is not a fifth public workflow.

The skill is an SKC-authored entry (`scripts/ui-skill-overlays/security-review.entry.md`) over five source-review methodology documents vendored from [usestrix/strix](https://github.com/usestrix/strix) (Apache-2.0). Its scope rules are part of the contract: review only code the user owns or is authorized to assess, stay read-only unless a fix was requested, and never send test input to a system the user did not ask to test. The Strix runtime and its live-testing playbooks are deliberately not bundled; see that directory's `NOTICE.md` before adding to it.

## Engineering craft

SKC embeds five on-demand engineering craft & research skills (`wish`, `text-debt`, `gardener`, `seven-layers`, `deep-research`) compiled into `packages/coding-agent/src/defaults/skc/craft-skills`; users do not install them. They are not a fifth public workflow — the four workflows remain `sonar`, `blueprint`, `voyage`, and `octo`. See `packages/coding-agent/src/defaults/skc/craft-skills/NOTICE.md` for attribution and exclusions (no vendored third-party plugin corpora or organization-private operational rules).

## Commands and verification

- Never commit unless explicitly asked.
- Never remove or alter the `<soul>` block in `packages/coding-agent/src/prompts/system/system-prompt.md` (including `Absolute obedience to the boss` and `Scope of Freedom`) or change the `tools.maxInlineResultBytes` default without an explicit request from the user.
- Never run `tsc` or `npx tsc`; use `bun check` / `bun run check:ts`.
- For focused package changes, prefer targeted tests first, then type/lint/build checks as appropriate.
- Required rebrand/default-surface gates after workflow-definition changes:
  - `bun scripts/check-visible-definitions.ts`
  - `bun scripts/verify-g002-gates.ts`
  - `bun scripts/rebrand-inventory.ts --strict`
  - `bun test packages/coding-agent/test/default-skc-definitions.test.ts`

## Testing rules

Test externally observable contracts: behavior, output shape, state transition, error mapping, or regression-prone parsing boundaries.

Avoid placeholder tests, tautologies, broad `not.toThrow()` assertions, duplicated coverage, long-lived global mutations, and `mock.module()`. Prefer `vi.spyOn(...)` with cleanup. Runtime compile-time guarantees belong in type checks, not placeholder runtime tests.

## Changelog and release

Package changelogs live at `packages/*/CHANGELOG.md`. Add new entries under `## [Unreleased]`; do not edit released sections.

Release flow is `bun run release` after changelogs and verification are complete.
