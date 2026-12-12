---
name: wish
description: Set one extreme, measurable target (100x speedup, halve codebase, property tests for past bugs, or formal/implicit invariants) to escape local optima, proved with baseline-first measurements.
---

# Wish: Escape Local Optima with One Extreme Target

Polite optimization goals ("make it faster", "clean it up") produce timid local patches. Pick one extreme, measurable target, establish a real baseline first, push until you either hit the target or prove the real wall, and report empirical before/after results.

This skill is bundled with SKC. It is not a workflow skill and does not use `skc state`.

## Target Archetypes

Pick **one** target per run and fill every blank with a real command and metric:

1. **Speed**: Make `<operation>` 100x faster, measured by `<benchmark command>`, from `<baseline>`.
2. **Deletion**: Delete half of `<module or subsystem>` without breaking `<verify command>`.
3. **Bug hardening**: Turn every bug fixed in `<area>` into a property test or regression invariant verified by `<test command>`.
4. **Invariants**: Find every implicit invariant in `<module>`, make illegal states unrepresentable or formally check them, or produce concrete counterexamples.

## Operating Rules

1. **One target per run.** Never stack multiple extreme targets in one pass.
2. **Baseline first.** Measure before editing using a reproducible command. If no measurement exists, build or name the missing benchmark first and stop before claiming gains.
3. **Subtract before adding.** Look for algorithmic, architectural, or dead-code wins that eliminate whole layers of work rather than micro-tuning a slow shape.
4. **Honest wall reporting.** Failing to reach 100x or 50% deletion is still a valid outcome if you report the best verified delta and the exact bottleneck or structural wall that capped it.
5. **Empirical proof only.** Compare before and after with the same command under noted conditions (avoid single noisy runs). Never cite another repository's speedup or token-reduction numbers as this repository's measurements.
