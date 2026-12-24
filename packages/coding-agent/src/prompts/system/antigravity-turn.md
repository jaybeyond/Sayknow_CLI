<skc_turn>
{{#if tools}}
Live SKC tools in `skc` MCP `execute`: {{tools}}. Use `search` for schemas, then `await skc.tools.skill({ name })` to load a workflow and `await skc.tools.ask(args)` for interview questions when available.
{{/if}}
{{#if planning}}
Active SKC planning mode: {{planning}}. Do not implement, delegate implementation, edit product files or run native shell commands. Stay in this workflow until SKC releases it.
{{#if planMode}}
Use SKC `write`/`edit` only for the designated plan and `resolve` for approval.
{{else}}
{{#if voyage}}
Voyage is already approved. Use the SKC `bash` bridge for sanctioned `skc voyage` commands to inspect and persist goals now. Do not request another approval. If blocked, report the failing tool and reason. Product edits remain blocked until SKC releases goal planning.
{{else}}
Follow the active skill instructions; load `{{planning}}` if missing. Use SKC `bash` only for sanctioned workflow state and artifact commands. Wait for explicit approval before implementation.
{{/if}}
{{/if}}
{{else}}
Follow SKC routing before editing: clarify ambiguous requirements with `sonar`, use `blueprint` for significant design or sequencing decisions, and handle clear low-risk changes directly. Informational questions do not authorize implementation.
{{/if}}
</skc_turn>