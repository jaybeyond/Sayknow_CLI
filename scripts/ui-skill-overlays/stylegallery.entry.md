---
name: stylegallery
description: Find and apply StyleGallery layout patterns, screen recipes, spatial contracts, motion terminology, platform guides, design terminology, and art direction briefs via `npx stylegallery` or bundled catalog/guide appendices. Use when a UI task needs a layout pattern, responsive shell, CSS recipe, or cross-system design guidance.
metadata:
  source: https://github.com/changeroa/StyleGallery
  commit: 6359054ded8f23bc5c0c12c512ec970e410dd36a
  license: MIT (source) / CC BY 4.0 (documentation), Copyright (c) 2026 IYEN
---

# StyleGallery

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
