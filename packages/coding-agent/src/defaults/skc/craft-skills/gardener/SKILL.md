---
name: gardener
description: Specify or run a restrained, event-triggered single-smell codebase pass that converts recurring bad patterns into deterministic types, lints, or tests.
---

# Gardener: Restrained Event-Triggered Determinism Pass

A gardener pass is a small, bounded maintenance pass that makes a repository more deterministic and then stops. It encodes bad patterns into checks so future turns and contributors cannot reintroduce them.

This skill is bundled with SKC. It is not a workflow skill and does not use `skc state`.

## Scheduling Rule

- Do not create a recurring cron or timer schedule unless the user explicitly asked to schedule it.
- Prefer event-triggered wakeups (PR opened, CI failure, specific path changed) over polling loops. Use a clock only when no real event exists, and state why.

## Five-Field Spec

Before running or handing off a gardener pass, fill every line explicitly:

- **Goal (with a number)**: Concrete measurable target (for example, "keep always-on agent markdown under 8 KB" or "zero new `any` in `src/`").
- **Judgment to apply**: Exactly which smell becomes a mechanical check, and which paths are out of scope.
- **Trigger**: Existing repository or CI event (or justified clock fallback).
- **Self-check**: The exact verification command whose failure means the pass is wrong.
- **One boundary question**: The single decision the pass must never guess on its own.

## One-Pass Execution

When the user asks to run one pass:

1. Restate the five-field spec concisely.
2. Touch **one** smell only.
3. Encode the rule as a type, lint, schema, or test whenever a tool can decide it (determinism before prose).
4. Run the self-check command and show the actual output.
5. Stop — do not chain a second smell in the same run.

## Out-of-Scope Boundary

Unless explicitly named by the user, keep credentials, billing, legal text, deployment/enrollment secrets, and files outside the repository strictly out of scope.
