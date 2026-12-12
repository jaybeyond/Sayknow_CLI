# Bundled Engineering Craft Skills Notice

`packages/coding-agent/src/defaults/skc/craft-skills/` contains SKC-authored on-demand engineering craft skills (`wish`, `text-debt`, `gardener`, `seven-layers`). They are **not** public workflow skills: the four public workflows remain `sonar`, `blueprint`, `voyage`, and `octo`.

## Attribution and Provenance

These skills are original SKC adaptations inspired by the public engineering methodology published by Lauren Tan (`@poteto`), including:

- *All Code Is Slop (Except Mine)* talk and the 7-layer determinism checklist (`@poteto`, Dec 2026)
- Public notes on alignment restatement, empirical verification, extreme targets (`wish`), shrinking always-on agent text debt (`text-debt`), event-triggered single-smell maintenance (`gardener`), and precise engineering vocabulary (`12 terms`)

## Deliberate Exclusions

- No third-party plugin corpora (such as `pstack` skill bodies) are vendored or redistributed here.
- No organization-specific or private operational rules are included in the public SKC bundle; those belong in user-local `~/.skc/agent/SYSTEM.md` or repository-local `AGENTS.md`.
