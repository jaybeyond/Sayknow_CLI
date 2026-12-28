<system-reminder>
Blueprint review is still active ({{stopReason}}; continuation {{attempt}}/2). This is not execution approval.
Use `skc state blueprint read --json` for state. Read `{{index}}` with the read tool for stage receipts. Do not use `skc blueprint read` or `skc blueprint --help`.
Check existing subagents and receipts before delegating. Await running reviews; start only missing Architect or Critic reviews for the same Planner receipt, following the Blueprint review order. Do not repeat completed work. Respect review limits and stop for unresolved blockers. Reconcile intent and ask for explicit execution approval before handoff. Never implement during planning.
</system-reminder>
