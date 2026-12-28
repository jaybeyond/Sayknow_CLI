Invoke another available skill in the current turn.

<conditions>
- A SKILL document instructs you to chain into another skill on completion (e.g. Blueprint → Voyage)
- You finished one skill's workflow and the next step requires another skill's full prompt context
</conditions>

<instruction>
- `name` is the skill name as it appears in `/skill:<name>` (e.g. `blueprint`, `voyage`, `octo`, `sonar`, a bundled UI skill such as `stageshow`, `emil-design-eng`, `stylegallery`, or `gemini-frontend-design`, `security-review`, or a bundled craft/research skill such as `wish`, `text-debt`, `gardener`, `seven-layers`, or `deep-research`)
- `names` lets you batch-load multiple non-workflow skills (such as bundled UI skills `["stageshow", "stylegallery", "emil-design-eng"]`) in a single tool call to avoid extra round trips. Canonical workflow skills (`sonar`, `blueprint`, `voyage`, `octo`) must still be invoked individually via `name`.
- `section` fetches only specific appendix/section content (e.g. `"craft.md"`, `"craft,framing"`, `"outline"`, or `"full"`). Bundled UI skills with large appendices default to hybrid mode (mandatory core rules + compact appendix index); pull only the 1–2 appendices you need via `section` or `read("skill://<name>/<appendix>")` (or search across all UI skills via `read("skill://ui-skills/search?q=<keywords>")`).
- `args` is the free-form argument string the skill would receive after `/skill:<name>` on the command line
- The tool loads the callee's SKILL.md into the current turn and handles native workflow caller→callee state handoff when the caller is one of the built-in SKC workflows.
- For a finalized Blueprint approved through the `ask` approval gate, call `skill` with the selected `voyage` or `octo` destination directly. Do not rewrite `final` or use `--force`.
- The chain is refused while a native workflow caller is still active. If your current skill is one of `sonar`, `blueprint`, `voyage`, or `octo` and has not yet reached a terminal phase, prepare it first with `skc state <skill> write --input '{"current_phase":"handoff"}' --json`; no other handoff command is needed. Bundled UI skills and runtime project/user skills do not use `skc state <skill>`.
- Call once per canonical workflow chain step. To chain `A → B → C`, A calls `skill(B)`; B's next agent turn calls `skill(C)`.
</instruction>

<critical>
- Do NOT use this tool to "remind yourself" of a skill you're already running. The current SKILL.md is already in your context.
- Do NOT chain into the same skill recursively. If a skill's flow needs another iteration, follow its in-document instructions.
- `name` MUST be one concrete skill name, NOT a glob or wildcard. Passing `*`, `?`, or a pattern like `git-*` is rejected immediately — the `--skills '*'` launch filter is unrelated to this tool's `name`.
- The chained skill's planning/execution-boundary rules still apply. Chaining does not grant execution approval.
</critical>

<examples>
# Hand off from Blueprint to Voyage after an approved plan
{"name": "voyage", "args": "track execution of .skc/plans/blueprint/<run-id>/pending-approval.md"}

# Trigger Sonar with no arguments
{"name": "sonar"}
</examples>
