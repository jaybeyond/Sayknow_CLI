---
name: seven-layers
description: Audit a repository against the 7-layer determinism checklist (codebase shape through agent judgment) and use 12 precise engineering terms instead of vague quality requests.
---

# Seven Layers & Precision Vocabulary

When an agent seems to make repeated mistakes, do not start by lengthening the prompt. Inspect whether the repository lacks cheaper deterministic layers or teaches bad patterns. Rules and prompts belong at the last layer.

This skill is bundled with SKC. It is not a workflow skill and does not use `skc state`.

## Two Models — Keep Them Distinct

- **Inverted cost pyramid** (where to invest time; cheaper and broader at the top, costlier at the bottom):
  1. Codebase shape (APIs, module boundaries, refactors)
  2. Static analysis (types, lints, compilers, tests, CI)
  3. Verification (runtime invariants, formal methods)
  4. Prose (rules, skills, `AGENTS.md`)
  5. Human review
- **7-layer determinism checklist** (how to audit a concrete repository): Layers 1–6 are decided by machines; Layer 7 holds only judgment calls Layers 1–6 cannot decide, and prose changes should be backed by observable verification or evals.

## The 7-Layer Audit Checklist

Inspect the actual repository before scoring. Mark missing layers honestly as `absent` — never invent coverage that is not present.

1. **Codebase shape**: Illegal states are unrepresentable in types; deep modules with clear boundaries; repo-wide changes use AST codemods (`ast_edit`) rather than fragile find-and-replace; dead code and legacy APIs are deleted so agents do not copy stale patterns.
2. **Static analysis**: Type checking, custom lints, formatting, import/dependency boundary rules, and unused-export/dead-code checks catch mistakes before execution.
3. **Testing**: Integration and end-to-end tests verify real observable behavior (prioritized over brittle unit mocks); snapshots/golden files, property/fuzz tests, contract/differential tests, and mutation checks where warranted.
4. **Formal methods** *(optional — only for high-risk concurrency, retries, state machines, or parsers)*: TLA+, Lean/Coq, Z3, or design-by-contract. Most repositories legitimately leave this layer empty.
5. **Runtime**: Assertions, invariants, structured tracing, feature flags, canaries, or record/replay and deterministic simulation where applicable.
6. **Feedback loop**: Fast reproducible build and test loop, CI gates, sandboxed verification, and evals when changing prompts or skills.
7. **Agent judgment**: Always-on rules stay short; task-specific judgment lives in on-demand skills; never add a rule sentence unless removing it demonstrably degrades outcomes.

### Audit Output Contract

Report each layer's **verified current state**, its **highest-leverage gap**, and the **cheapest mechanical upgrade** (preferring Layers 1–3 and 6 before adding any prose to Layer 7).

## Twelve Precision Engineering Terms

You can only ask for (and build toward) what you can name precisely. Replace vague adjectives ("snappy", "reliable", "clean") with exact terms when scoping or reviewing work:

| Term | Use when specifying or reviewing |
| --- | --- |
| `coyote time` | A brief forgiveness window after a strict cutoff (e.g., undo-send or focus-grace delay) |
| `hitstop` | A brief pause on impact so a critical state change reads clearly |
| `impact frame` | The single visual/state frame that sells a transition or collision |
| `perceived latency` | User-felt wait time, not merely backend/server duration |
| `optimistic UI` | Render the expected success state immediately and roll back cleanly on failure |
| `graceful degradation` | Preserve a usable path when an optional capability or service is absent |
| `progressive disclosure` | Reveal secondary detail only when the user actually needs it |
| `information scent` | Clear cues showing where the next action leads before taking it |
| `liveness` | The system eventually makes forward progress (does not stall indefinitely) |
| `deadlock freedom` | No circular wait across locks, queues, or coordinating workers |
| `linearizability` | Concurrent operations appear atomic in a consistent real-time order |
| `vacuously true` | A universal check over an empty set passes for the wrong reason — guard against empty-input false greens |
