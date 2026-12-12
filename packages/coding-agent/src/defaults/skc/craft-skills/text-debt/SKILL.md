---
name: text-debt
description: Shrink bloated agent-facing docs (AGENTS.md, rules, always-on prompts) one slice at a time by replacing mechanically enforceable prose with types, lints, or tests.
---

# Text Debt: Replace Enforceable Prose with Mechanical Checks

Unstructured prose that an agent reads on every turn is a liability whenever it restates code, duplicates a linter, or drifts out of sync with the tree. Code has a compiler and tests; stale prose does not.

This skill is bundled with SKC. It is not a workflow skill and does not use `skc state`.

## Scope

- Default to the files the user names (`AGENTS.md`, `SYSTEM.md`, rules, always-on architecture docs, or skills).
- If no files are named, produce a byte-size inventory and classification only — do not edit on an unnamed sweep.

## One-Slice Workflow

Work strictly one file (or one cohesive slice) per pass:

1. **Inventory**: List every file in scope with its current byte size.
2. **Classify each claim** (not each file):
   - *Restates an existing check*: already enforced by a type check, lint rule, schema, test, or CI gate you opened and verified.
   - *Mechanically enforceable*: not checked yet, but a small type constraint, lint rule, or test can fail on a real violation.
   - *Irreducible judgment*: a genuine trade-off or operational boundary no tool can decide.
3. **Delete verified duplicates**: Remove claims that merely restate an existing check you opened and confirmed.
4. **Convert before deleting**: For a mechanically enforceable claim, add the smallest type, lint, or test that actually fails on a real violation — then delete the prose. Do not keep both.
5. **Preserve safety fences**: Never delete operational, security, legal, billing, credential, or release-safety rules until a real mechanical check exists and fails on a violation.
6. **Verify before continuing**: Run the repository's real verify command after each file before moving to the next.

If the very first deletion would remove a project rule that has no replacement check yet, stop and name that rule explicitly.

## Prohibitions

- Never wipe `AGENTS.md` or project rules in a single pass.
- Never move task-specific judgment into an always-on file just to "save" it — keep always-on docs short and put situational judgment in on-demand skills.
- Never add a new prose section explaining the cleanup; report the before/after byte counts and the verify command output.
