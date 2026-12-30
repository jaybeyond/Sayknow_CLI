# Notices

Sayknow-CLI is an **independently developed, MIT-licensed** project. It descends
from the original MIT work of Mario Zechner and Can Bölük, and from Gajae Code
(Yeachan-Heo and Gajae Code Contributors), and extends that
lineage substantially with its own features, workflows, tooling, and brand. It
is **not** maintained or endorsed by the original authors.

As the MIT License requires, the original authors' copyright notices are
retained in [`LICENSE`](LICENSE) alongside Sayknow-CLI's own copyright.

Sayknow-CLI also builds on lessons from a small family of agent harnesses and keeps
attribution visible:

- [`oh-my-pi`](https://github.com/jaybeyond/oh-my-pi) — the upstream red-octopus lineage and implementation DNA.
- [`Yeachan-Heo/gajae-code`](https://github.com/Yeachan-Heo/gajae-code) — external MIT-licensed reference project (MIT License, Copyright (c) 2025-2026 Yeachan-Heo and Gajae Code Contributors). Sayknow-CLI is developed independently and does not mirror or sync from it; selected historical fixes marked `port` were referenced or adapted from it, and its copyright notice is retained in [`LICENSE`](LICENSE).
- [`oh-my-codex`](https://github.com/jaybeyond/oh-my-codex) — Codex-focused orchestration experiments.
- [`oh-my-claudecode`](https://github.com/jaybeyond/oh-my-claudecode) — Claude Code workflow exploration.
- [`jjongguet/gjc-plugin`](https://github.com/jjongguet/gjc-plugin) — contract reference for `packages/coding-agent/bundles/verification-receipts` (MIT License, Copyright (c) 2026 jjongguet). Independent re-implementation, no source copied; license text in that directory's `LICENSE.gjc-plugin`.
- [`morluto/rea`](https://github.com/morluto/rea) — the `reverse_engineer` tool runs the pinned `rea-agents` npm release (MIT License, Copyright (c) 2026 morluto) on demand. REA is not vendored here; its CLI command list for the pinned version is mirrored in `packages/coding-agent/src/tools/reverse-engineer.ts`.
- [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) — interaction and safety design reference for the native `computer` tool extensions (MIT License, Copyright (c) 2026 Walid Boulanouar): background Accessibility element control, password/secure-field exclusion, `dry_run`/`background`/`drive` modes, safe `open` validation, double-Escape kill-switch, Drive-mode human input takeover with pointer tolerance, deterministic safety-gate rules (including always-confirm payment/login/system/secret guards and context-aware `Delete`/`Return`/duplicate-send checks), post-action verification, stuck-run early stopping, and per-app notes. Independently implemented in Rust and TypeScript for Sayknow-CLI; no upstream source copied or synced.

## Vendored submodules

- [`Decepticon`](https://github.com/PurpleAILAB/Decepticon) — vendored at `vendor/decepticon` (git submodule, Apache License 2.0). Autonomous Red Team agent by PurpleAILAB; license in `vendor/decepticon/LICENSE`.
- [`emilkowalski/skills`](https://github.com/emilkowalski/skills) — vendored at `packages/coding-agent/src/defaults/skc/ui-skills` (MIT License, Copyright (c) 2026 Emil Kowalski). Bundled frontend UI/UX craft skills; license in that directory's `LICENSE`.
- [`Appllama/appllama-skills`](https://github.com/Appllama/appllama-skills) — vendored at `packages/coding-agent/src/defaults/skc/ui-skills` (MIT License). Bundled native mobile app-design skill; license in that directory's `LICENSE.appllama`. The Appllama name and logo are trademarks of Antmind Ventures Private Limited and are used only for attribution.
- [`usestrix/strix`](https://github.com/usestrix/strix) — vendored at `packages/coding-agent/src/defaults/skc/security-skills` (Apache License 2.0, Copyright 2025 OmniSecure Inc.). Five source-review methodology documents inlined into the bundled `security-review` skill, modified as described in that directory's `NOTICE.md`; license in that directory's `LICENSE.usestrix`. The Strix runtime and its live-testing playbooks are not vendored.
- [`astral-tl`](https://github.com/astral-sh/astral-tl) 0.7.11 — vendored at `crates/astral-tl-vendored` from the crates.io release (MIT License, Copyright (c) 2021 Timo). HTML parser used by the native HTML-to-Markdown conversion. The only source change is a limit of 1,000 open elements in `src/parser/base.rs`, so a deeply nested page cannot overflow the stack; upstream is archived and unmaintained (RUSTSEC-2026-0444). License in that directory's `LICENSE`.
