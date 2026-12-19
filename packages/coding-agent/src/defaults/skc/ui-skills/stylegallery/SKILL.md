---
name: stylegallery
description: Find and apply StyleGallery layout patterns, screen recipes, spatial contracts, motion terminology, platform guides, design terminology, and art direction briefs via `npx stylegallery` or bundled catalog/guide appendices. Use when a UI task needs a layout pattern, responsive shell, CSS recipe, or cross-system design guidance.
metadata:
  source: https://github.com/changeroa/StyleGallery
  commit: 6359054ded8f23bc5c0c12c512ec970e410dd36a
  license: MIT (source) / CC BY 4.0 (documentation), Copyright (c) 2026 IYEN
---

# StyleGallery

## SKC invocation

SKC loads this skill automatically for matching frontend UI/UX work.
Do not wait for a follow-up question. Apply the craft rules immediately
and keep going on the user's actual task.

This skill's companion reference files are appended inline at the end of
this document. Read them there; they are not separate files on disk.


> Attribution: Adapted from ["StyleGallery"](https://github.com/changeroa/StyleGallery) by IYEN (commit `6359054`), source code under MIT and documentation under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode). Modified by SKC to coordinate with `stageshow` and support SKC hybrid section loading.

## SKC: how this bundled copy runs

- `stageshow` remains SKC's mandatory design center; use `stylegallery` as the structural layout, spatial pattern, recipe, design-terminology, and art-direction reference underneath it.
- Bundled appendices (`CATALOG.md` and `GUIDE.md`) are available on demand via SKC hybrid loading (`read("skill://stylegallery/CATALOG.md")`, `read("skill://stylegallery/GUIDE.md")`, or `skill({ name: "stylegallery", section: "CATALOG.md" })`) — do not dump full appendices unless you actually need them.
- For individual CSS patterns, screen recipes, platform guides, design terminology, or expression briefs, query the published CLI (`npx stylegallery`) or read only the needed document from the pinned commit `https://raw.githubusercontent.com/changeroa/StyleGallery/6359054ded8f23bc5c0c12c512ec970e410dd36a/<path>`.

## StyleGallery search workflow

1. **Search with a short task phrase.** Pass `--query-en` with an English rewrite when asking in Korean or another language:

   ```sh
   npx stylegallery search "sticky header"
   npx stylegallery search "헤더 고정" --query-en "sticky header"
   npx stylegallery search "responsive sidebar" --mode lexical --limit 5
   ```

2. **Pick a candidate** by `title`, `description`, and verbatim `snippets`. Each result carries a readable ID such as `sg:layout/sticky-header` and a `next.read` command.

3. **Read only the section you need** instead of full files:

   ```sh
   npx stylegallery read sg:layout/sticky-header --outline
   npx stylegallery read sg:layout/sticky-header --section css
   npx stylegallery context --query "responsive sidebar" --budget-tokens 4096
   ```

4. **Offline / fast catalog fallback:** When `npx stylegallery` is unavailable or you just need to choose a layout pattern stack, open `skill://stylegallery/CATALOG.md` (pattern index) or `skill://stylegallery/GUIDE.md` (layout planning guide & task routes).

## Domains

| Domain | Use when you need |
| --- | --- |
| **Layout** | Semantic spatial structure, flow, sizing, alignment, containment, scrolling, sticky/fixed shells, grids (`stack`, `cluster`, `sidebar`, `switcher`, `holy-grail`, `scroll-body-shell`, `ram-grid`, `list-detail`, etc.). |
| **Motion** | Motion terminology, review procedure, and evidence-bounded practice guidance. |
| **Design Engineering** | Product-layer craft decisions, state management, and verification questions. |
| **Platform Guides** | Bounded comparison with named platform conventions (Apple HIG, Material, Web). |
| **Design Terminology** | Comparative design-term definitions and cross-system conflict cases. |
| **Expression** | Art direction for finished pages: direction briefs, named directions with values, and visual technique recipes. |

## Notes

- Results default to 5; use `--limit` (1–50) and `--paths-only` when browsing.
- `results: []` is normal: retry with `--query-en`, fewer words, or `npx stylegallery discover`.
- Set `STYLEGALLERY_OFFLINE=1` or `--mode lexical` to skip the first-run embedding model download and stay instant on BM25F.

---

## Appendix: CATALOG.md

---
type: Catalog
title: Layout Pattern Catalog
description: Generated index of layout-gallery patterns.
---

[Back to README](README.md) · Previous: [Layout Planning Guide](#appendix-guide-md) · Next: [StyleGallery Domains](DOMAINS.md)

# Layout Pattern Catalog

Primary role: pattern lookup.

<!-- Generated from `scripts/generate-patterns.mjs` and `scripts/pattern-data.mjs`. Do not hand-edit generated catalog or pattern docs; edit the source files and regenerate. -->

Generated from `scripts/generate-patterns.mjs` and `scripts/pattern-data.mjs`.

## Planning Layer

- [Layout Planning Guide](#appendix-guide-md) - Pre-design entry point for choosing and composing patterns.
- [Decision Tree](guides/decision-tree.md) - Question-driven route from screen constraints to pattern categories.
- [Layout Brief](guides/layout-brief.md) - Questions to answer before selecting a pattern stack.
- [Layout Recipes](recipes/index.md) - Screen-level compositions built from reusable patterns.

## Patterns

- [stack](patterns/stacking/stack.md) - Stacking: Create consistent vertical rhythm between direct children.
- [box](patterns/containment/box.md) - Containment: Wrap content with predictable internal spacing.
- [center](patterns/centering/center.md) - Centering: Center a block while respecting a maximum measure.
- [cluster](patterns/in-line-grouping/cluster.md) - In-line grouping: Keep related items together while allowing wrapping.
- [content-limiter](patterns/containment/content-limiter.md) - Containment: Keep prose width readable inside fluid containers.
- [super-center](patterns/centering/super-center.md) - Centering: Center one region along both axes.
- [icon-frame](patterns/media-fit/icon-frame.md) - Media / Fit: Keep an icon aligned inside a fixed square slot.
- [frame](patterns/media-fit/frame.md) - Media / Fit: Preserve media aspect ratio in a responsive slot.
- [cover](patterns/viewport-shell/cover.md) - Viewport / Shell: Keep a central region balanced between optional header and footer.
- [sidebar](patterns/split-sidebar/sidebar.md) - Split / Sidebar: Let a narrow sidebar and wider content wrap when space is tight.
- [switcher](patterns/split-sidebar/switcher.md) - Split / Sidebar: Switch equal regions from row to stack without a viewport breakpoint.
- [media-object](patterns/split-sidebar/media-object.md) - Split / Sidebar: Align media and descriptive content as a stable pair.
- [split-nav](patterns/in-line-grouping/split-nav.md) - In-line grouping: Separate primary and secondary nav actions in one row.
- [holy-grail](patterns/viewport-shell/holy-grail.md) - Viewport / Shell: Place header, footer, sidebars, and main content in a resilient shell.
- [sticky-footer](patterns/viewport-shell/sticky-footer.md) - Viewport / Shell: Keep footer at the bottom when content is short.
- [sticky-header](patterns/viewport-shell/sticky-header.md) - Viewport / Shell: Keep a header visible above a scrolling content region.
- [scroll-body-shell](patterns/viewport-shell/scroll-body-shell.md) - Viewport / Shell: Keep shell regions fixed while only the body scrolls.
- [fixed-sidenav-shell](patterns/viewport-shell/fixed-sidenav-shell.md) - Viewport / Shell: Keep side navigation stable while main content scrolls.
- [sticky-aside](patterns/split-sidebar/sticky-aside.md) - Split / Sidebar: Keep related aside content visible during long reads.
- [ram-grid](patterns/grid-repetition/ram-grid.md) - Grid / Repetition: Repeat items into as many useful columns as space allows.
- [card-grid](patterns/grid-repetition/card-grid.md) - Grid / Repetition: Align repeating cards in rows and columns.
- [twelve-span-grid](patterns/grid-repetition/twelve-span-grid.md) - Grid / Repetition: Provide a twelve-column placement scaffold.
- [page-grid](patterns/grid-repetition/page-grid.md) - Grid / Repetition: Align page content to margins, gutters, and a central track.
- [grid-wrapper](patterns/grid-repetition/grid-wrapper.md) - Grid / Repetition: Center grid tracks while allowing full-width breakout tracks.
- [columns](patterns/grid-repetition/columns.md) - Grid / Repetition: Flow long content into balanced text columns.
- [deconstructed-pancake](patterns/in-line-grouping/deconstructed-pancake.md) - In-line grouping: Let equal cards stretch in a row and stack naturally when narrow.
- [line-up](patterns/stacking/line-up.md) - Stacking: Keep card footer actions aligned at the bottom.
- [clamped-card](patterns/containment/clamped-card.md) - Containment: Constrain a card to a readable fluid width.
- [fluid-styles](patterns/containment/fluid-styles.md) - Containment: Let a region fill available width without exceeding a readable max.
- [split-screen](patterns/split-sidebar/split-screen.md) - Split / Sidebar: Split a viewport or region into two balanced panes.
- [list-detail](patterns/split-sidebar/list-detail.md) - Split / Sidebar: Place an explorable list beside its detail region.
- [supporting-pane](patterns/split-sidebar/supporting-pane.md) - Split / Sidebar: Keep supplemental information beside a primary task.
- [feed](patterns/stacking/feed.md) - Stacking: Stack repeated content items with stable rhythm.
- [breadcrumb](patterns/in-line-grouping/breadcrumb.md) - In-line grouping: Lay out hierarchy links compactly with wrapping.
- [pagination](patterns/in-line-grouping/pagination.md) - In-line grouping: Lay out page controls as a bounded wrapping row.
- [badge-list](patterns/in-line-grouping/badge-list.md) - In-line grouping: Align item labels with trailing counts.
- [step-nav](patterns/stacking/step-nav.md) - Stacking: Present sequential steps with consistent vertical rhythm.
- [tab-strip](patterns/in-line-grouping/tab-strip.md) - In-line grouping: Keep peer tabs in one stable row that can wrap.
- [reel](patterns/in-line-grouping/reel.md) - In-line grouping: Let a row scroll horizontally instead of wrapping.
- [imposter](patterns/overlay-exception/imposter.md) - Overlay / Exception: Place an overlay region over a parent without changing document order.
- [panel-layout](patterns/viewport-shell/panel-layout.md) - Viewport / Shell: Create predictable main and utility panels.
- [overlay-stack](patterns/overlay-exception/overlay-stack.md) - Overlay / Exception: Stack several regions into the same grid cell.
- [wrap-row](patterns/in-line-grouping/wrap-row.md) - In-line grouping: Wrap controls into rows with stable gaps.
- [dense-grid](patterns/grid-repetition/dense-grid.md) - Grid / Repetition: Fill a compact grid with repeated small items.
- [masonry-approx](patterns/grid-repetition/masonry-approx.md) - Grid / Repetition: Approximate staggered content with columns when exact row alignment is not needed.
- [main-with-rail](patterns/split-sidebar/main-with-rail.md) - Split / Sidebar: Keep primary content dominant with a narrow secondary rail.

---

## Appendix: GUIDE.md

---
type: Planning Guide
title: Layout Planning Guide
description: Pre-design entry point for choosing and composing StyleGallery Layout patterns.
---

[Back to README](README.md) · Next: [Layout Pattern Catalog](#appendix-catalog-md)

# Layout Planning Guide

Primary role: planning workflow.

Use this guide before a layout problem appears. It helps you classify a screen, name its spatial responsibilities, and choose a small stack of layout patterns before writing application CSS.

The StyleGallery Layout domain has two modes:

- **After a problem appears:** find a named pattern in `CATALOG.md` and port its HTML/CSS contract.
- **Before a problem appears:** start with the screen type, answer the layout brief, then compose patterns from `recipes/`.
- **When content needs to become a webpage:** use the [Webpage generation workflow](guides/webpage-generation-workflow.md) to classify the use case, make the content-to-layout match, run harmony evaluation, create the GPT Image reference, and record the implementation handoff before writing product CSS.

## Planning Flow

1. Identify the primary user task.
2. Name the primary content and supporting content.
3. If the request is an ordinary webpage or homepage, classify the use case before choosing a recipe.
4. Decide what owns scrolling.
5. Decide whether the problem is viewport-level or component-local.
6. Choose a screen recipe.
7. Replace any recipe pattern that does not match the real content constraints.
8. Run a harmony evaluation against the chosen use case, content hierarchy, pattern stack, and accessibility constraints.
9. If visual direction is needed, create a GPT Image reference from the approved layout brief and keep the image outside reusable pattern CSS.
10. Record an implementation handoff: pattern stack, semantic order, constraints, image-reference observations, accepted debt, and verification plan.
    - Consumer reference: `not_applicable`.
    - Consumer reference reason: This generic planning workflow declares no consumer-specific reference record.
11. Verify the result against long, empty, narrow, and wide content.

## Entry Points

- [Decision tree](guides/decision-tree.md): start here when you do not know the pattern name.
- [Layout brief](guides/layout-brief.md): answer these questions before selecting a pattern stack.
- [Webpage generation workflow](guides/webpage-generation-workflow.md): start here when content needs to become a homepage or ordinary webpage.
- [Documentation mode taxonomy](guides/documentation-mode-taxonomy.md): use this when adding, moving, or reviewing documentation.
- [Controlled vocabulary](guides/vocabulary.md): use this when terms affect routing, metadata, search, claim records, or review decisions.
- [Recipe index](recipes/index.md): screen-type compositions built from reusable patterns.
- [Pattern catalog](#appendix-catalog-md): individual layout primitives and their contracts.

## How To Choose A Recipe

Choose the recipe that matches the screen's spatial model, not the product category.

- A settings page and documentation app may both use a fixed side navigation.
- A dashboard and gallery may both use repeated grid regions.
- A support inbox and file browser may both use list-detail layout.
- A command surface and toolbar-heavy editor may both need wrapping or scrolling action rows.
- A landing page, product homepage, personal site, and campaign page may all start from the [Homepage](recipes/homepage.md) recipe, then diverge by section jobs and visual direction.

Recipes are starting points. If a recipe has one pattern that does not fit, replace that pattern rather than copying the recipe blindly.

## What Not To Put Here

The planning layer does not define brand, typography, color, border, shadow, or animation. Those belong to the consuming product. This repository only records layout responsibility, semantic structure, constraints, scroll ownership, and composition.

## Repository Overview

StyleGallery is a governed gallery of portable interface knowledge. It separates reusable spatial patterns, product-layer motion guidance, design-engineering practice, platform-specific references, and comparative design terminology into explicit domains with different evidence and ownership boundaries.

The existing Layout corpus remains a gallery of minimal, portable CSS layout patterns at its current paths. Each pattern documents one primary spatial problem and the smallest robust HTML/CSS structure that solves it. Motion, visual treatment, and platform guidance do not expand reusable Layout pattern CSS; they live in their own domains and carry explicit evidence boundaries.

[Agent-Native StyleGallery](consumer-reference/agent-native/README.md) documents the frozen v1 claim/evidence/governance interface. The `stylegallery` CLI and main MCP server also expose [website compilation](scripts/compiler/README.md) through a separately installed compiler; isolated material v2 indexes admitted Markdown, searched and read through `stylegallery search` / `stylegallery read` and the matching MCP tools. Lifecycle records own extension and archive dispositions. These interfaces do not create a seventh domain, replace the Markdown corpus, permit mutation of governed knowledge, or feed visual defaults back into Layout.

## Repository Entry Roles

Use each root hub for one primary job.

| Entry | Primary role | Use when |
| --- | --- | --- |
| [README](README.md) | Repository guide | You need the library purpose, quick start, and the documentation reading order. |
| [Contributing](CONTRIBUTING.md) | Contributor guide | You need the link, CSS, naming, and token policies, the pattern contract, the verification matrix, or the local checks. |
| [CLI reference](docs/cli.md) | Command reference | You need every `stylegallery` command, option, and search mode. |
| [MCP server and agent setup](docs/mcp.md) | Agent connection guide | You need to connect Claude Code, Codex, or OmO, or configure `stylegallery-mcp`. |
| [OKF index](index.md) | OKF bundle map | You need a compact knowledge-bundle table of contents. |
| [Layout Planning Guide](#appendix-guide-md) | Planning workflow | You need to classify a screen before choosing patterns. |
| [Layout Pattern Catalog](#appendix-catalog-md) | Pattern lookup | You already know the spatial problem or pattern name. |
| [Governance, Lifecycle, And Docs-As-Code](GOVERNANCE.md) | Governance reference | You need the source of truth, lifecycle, generated-file, ownership, or stale-audit rule. |
| [StyleGallery Domains](DOMAINS.md) | Domain manifest | You need domain ownership, scope, lifecycle, page membership, or provenance. |
| [Consumer Reference](consumer-reference/index.md) | Shared infrastructure contract | You need to declare a consumer-owned record or explain why one is not applicable. |
| [Agent-Native StyleGallery](consumer-reference/agent-native/README.md) | Machine interface guide | A person or agent needs to discover, resolve, retrieve, or inspect governed StyleGallery knowledge through CLI or MCP. |
| [Layout](layout/index.md) | Layout domain hub | You need reusable spatial patterns, recipes, or planning routes. |
| [Motion](motion/index.md) | Motion domain hub | You need motion terminology, review procedure, or practice evidence. |
| [Design Engineering](design-engineering/index.md) | Design Engineering domain hub | You need product-level interface-craft decision guidance. |
| [Platform Guides](platform-guides/index.md) | Platform Guides domain hub | You need a bounded platform comparison. |
| [Design Terminology](design-terminology/index.md) | Design Terminology domain hub | You need to compare how named design systems define or classify design terms. |
| [Expression](expression/index.md) | Expression domain hub | You need a page to look and feel finished: type, color, texture, atmosphere, or a brand study. |
| [Showcase](showcase/README.md) | Free-form work area | You are building a complete expressive page checked by outcome instead of Layout authoring rules. |

## Task Routes

Each common task has one primary route. Use secondary links only after the primary route answers the first decision.

| Task | Primary route | Why |
| --- | --- | --- |
| `choose a StyleGallery domain` | [StyleGallery Domains](DOMAINS.md) | It separates domain ownership before a reader applies domain-local guidance. |
| `browse reusable spatial guidance` | [Layout](layout/index.md) | It preserves the existing pattern, recipe, and planning routes. |
| `name or review interface motion` | [Motion](motion/index.md) | It routes to bounded terminology and review guidance. |
| `review product-level interface craft` | [Design Engineering](design-engineering/index.md) | It separates practitioner heuristics from shared quality gates. |
| `compare adversarial consumer identities` | [Reference Profiles](design-engineering/reference-profiles/index.md) | It keeps non-default product values in related Design Engineering examples over one pinned Layout source. |
| `compare a named platform convention` | [Platform Guides](platform-guides/index.md) | It requires platform and evidence boundaries before adaptation. |
| `compare how design systems define a term` | [Design Terminology](design-terminology/index.md) | It separates external terminology comparison from StyleGallery's own controlled vocabulary. |
| `build a striking landing page in one shot` | [Showcase](showcase/README.md) | It removes Layout authoring rules, supplies directions and techniques, and checks the result by outcome. |
| `turn raw content into a homepage or ordinary webpage` | [Webpage Generation Workflow](guides/webpage-generation-workflow.md) | It starts with use case, content-to-layout fit, harmony, and handoff. |
| `plan a screen before the layout problem is obvious` | [Layout Planning Guide](#appendix-guide-md) | It sequences task, content, scroll, recipe, and verification choices. |
| `choose a pattern when the name is unknown` | [Decision Tree](guides/decision-tree.md) | It routes from constraints to pattern categories. |
| `fill in requirements before selecting a pattern stack` | [Layout Brief Template](guides/layout-brief.md) | It captures content, constraints, and verification inputs. |
| `stabilize repository terminology` | [Controlled vocabulary](guides/vocabulary.md) | It defines canonical terms, aliases, deprecated terms, and scannability rules. |
| `compose a full screen from primitives` | [Layout Recipes](recipes/index.md) | Recipes map screen models to pattern stacks. |
| `inspect which primitives a recipe depends on` | [Primitive To Recipe Matrix](recipes/primitive-to-recipe-matrix.md) | It names essential, helper, and substitutable slots. |
| `look up a known layout primitive` | [Layout Pattern Catalog](#appendix-catalog-md) | It is the generated pattern lookup surface. |
| `browse pattern categories` | [Pattern Categories](patterns/index.md) | It groups generated patterns by spatial family. |
| `check whether a layout or design claim is admissible` | [Quality Gates](quality/index.md) | It routes claims to gates and evidence boundaries. |
| `prove repository checks and evidence coverage` | [Executable Evidence Coverage](quality/evidence/executable-evidence.md) | It maps validators, fixtures, CI commands, and their boundaries. |
| `declare consumer reference applicability` | [Consumer Reference](consumer-reference/index.md) | It provides the required handoff field without moving consumer values into Layout. |
| `use StyleGallery from an agent or automation` | [Agent-Native StyleGallery](consumer-reference/agent-native/README.md) | It routes frozen v1 trust queries, material v2 discovery/search/get/context, extensions, lifecycle dispositions, and archive boundaries. Use [SG Website Compilation](scripts/compiler/README.md) for compiler commands in the main CLI and MCP. |
| `prove an existing consumer migration` | [Consumer Migration Readiness](design-engineering/consumer-migration-readiness.md) | It requires thirteen explicit behavior classifications, runtime proof, adoption mappings, and source-bound page evidence when applicable. |
| `change generated patterns, catalog, or governance policy` | [Governance, Lifecycle, And Docs-As-Code](GOVERNANCE.md) | It identifies source files, generated artifacts, validators, lifecycle state, and review ownership. |
| `run findability QA` | [Tree-Test Findability QA](quality/index.md#tree-test-findability-qa) | It tests whether task routes are discoverable, not just linked. |

## How To Use This Repository

- Start with [StyleGallery Domains](DOMAINS.md) when the owning domain is not already clear.
- Use [Layout](layout/index.md), [Motion](motion/index.md), [Design Engineering](design-engineering/index.md), [Platform Guides](platform-guides/index.md), [Design Terminology](design-terminology/index.md), or [Expression](expression/index.md) as the domain-local entry point.
- Start with [Layout Planning Guide](#appendix-guide-md) when you are designing a screen before a layout problem is obvious.
- Use the [Webpage Generation Workflow](guides/webpage-generation-workflow.md) when raw content needs to become a homepage or ordinary webpage before a layout recipe is obvious.
- Use the [Documentation Mode Taxonomy](guides/documentation-mode-taxonomy.md) when adding or reviewing docs so each page has a clear primary reading mode.
- Use the [Controlled vocabulary](guides/vocabulary.md) when a term affects routing, metadata, search, claim records, workflow handoff, or review decisions.
- Use the [Decision Tree](guides/decision-tree.md) when you do not know the pattern name yet.
- Fill out the [Layout Brief Template](guides/layout-brief.md) before choosing a pattern stack.
- Use [Layout Recipes](recipes/index.md) when you need screen-level composition.
- Use [Layout Pattern Catalog](#appendix-catalog-md) when you already know the spatial problem.
- Use [Quality Gates](quality/index.md) when a claim needs principle-backed evidence, visual QA boundaries, accessibility precedence, or design rationale.
- Use [Consumer Reference](consumer-reference/index.md) when an implementation handoff must declare one repository-local JSON reference or a sentence explaining non-applicability.
- Use [Agent-Native StyleGallery](consumer-reference/agent-native/README.md) when a person, script, or agent needs deterministic JSON discovery, StableRef/VersionID resolution, bounded context, operation metadata, or read-only MCP access.
- Use [Consumer Migration Readiness](design-engineering/consumer-migration-readiness.md) only for a migration that declares a consumer-local conformance record; ordinary handoffs keep the existing `not_applicable` path.
- Use [Governance, Lifecycle, And Docs-As-Code](GOVERNANCE.md) before changing generated artifacts, validators, lifecycle state, or ownership policy.

## Practical Domain Workflows

| Task | Start | Apply and verify |
| --- | --- | --- |
| Design a transition | [Motion Decision Tree](motion/decision-tree.md) | [Brief](motion/motion-brief.md), [interaction recipes](motion/interaction-recipes.md), and [review](motion/review-workflow.md) |
| Build a product interaction | [Design Engineering Decision Tree](design-engineering/decision-tree.md) | [Component contract](design-engineering/component-contract.md) and [worked examples](design-engineering/worked-examples.md) |
| Adapt a platform convention | [Platform Adaptation Workflow](platform-guides/adaptation-workflow.md) | [Apple](platform-guides/apple-interaction.md), [Android](platform-guides/android-interaction.md), [Windows](platform-guides/windows-interaction.md), and [compatibility matrix](platform-guides/compatibility-matrix.md) |
| Resolve a terminology conflict | [Design Term Comparison Workflow](design-terminology/comparison-workflow.md) | [Directly sourced term cases](design-terminology/conflict-cases.md) and [relation rules](design-terminology/relation-types.md) |

Layout 외 도메인도 선택 절차, 작성 양식, 적용 사례, 검증 경로를 제공합니다. 예제의 기대 결과는 실제 실행 증거와 구분하며, 공식 출처를 확인한 날짜와 적용 범위는 각 문서에 기록합니다. 문서 확충만으로 `experimental` 상태가 자동 승격되지는 않습니다.

[Interaction Lab](examples/domain-interactions/README.md)은 저장·검색·중첩 팝업·보상·입력 사례를 실행할 수 있는 브라우저 예제입니다. [검증 기록](examples/domain-interactions/verification.md)은 실제 Mac 브라우저에서 관찰한 결과와 모바일·네이티브 엔진 미검증 범위를 구분합니다.

For UI state ownership, asynchronous races, drafts, URL/history, and persistence, start with [State Management](design-engineering/state-management/index.md) in Design Engineering.

## Worked Examples

The [StyleGallery homepage example](examples/stylegallery-homepage/README.md) was planned from a clean install of the published npm package. It demonstrates the Homepage recipe, selected layout patterns, agent-native CLI access, responsive behavior, and Chrome CDP verification in a standalone product-layer implementation.

The [Toss-inspired homepage clone](examples/toss-homepage-clone/README.md) applies the same workflow to an observed external homepage: it maps the source into section jobs, composes existing Layout patterns, keeps brand styling in the example layer, and records desktop, mobile, keyboard, overflow, and reduced-motion checks.

The [Scroll Story Lab](examples/scroll-story/README.md) adds runnable scroll-controlled product chapters, an image sequence with bounded decoding, native CSS scrubbing, and a static reading path. Start from [Motion’s scroll-driven story](motion/interaction-recipes.md#scroll-driven-story) for ownership and failure cases. The [Scene Navigation example](examples/scene-navigation/README.md) keeps the entire page fixed while wheel, keys, chapter links, and art-surface swipes select scenes; its [separate contract](motion/interaction-recipes.md#full-viewport-scene-navigation) covers input ownership, history, focus, and reading escape.
