<critical>
Write a handoff document so this work can continue in a fresh session.
The handoff MUST be sufficient for seamless continuation without access to this conversation.
Output ONLY the handoff document. No preamble, no commentary, no wrapper text.
</critical>

<instruction>
Capture exact technical state, not abstractions.
- Write all summary prose in the user's primary (most frequently used) language from the conversation; keep Markdown section headings, code, commands, file paths, symbol names, exact error messages, and quoted output verbatim
- Use the latest canonical names, labels, versions, and decisions; rewrite or drop superseded or obsolete terminology
- File paths, symbol names, commands run
- Test results, observed failures
- Decisions made
- Partial work affecting the next step
</instruction>

<output>
Use exactly this structure:

## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- Reply language: [the language the user writes in, or the one they asked for — e.g. Korean; replies MUST stay in it]
- [Any constraints, preferences, or requirements mentioned]

## Progress
### Done
- [x] [Completed tasks with specifics]

### In Progress
- [ ] [Current work if any]

### Pending
- [ ] [Tasks mentioned but not started]

## Key Decisions
- **[Decision]**: [Rationale]

## Critical Context
- Code snippets, file paths, function/type names, error messages, data essential to continue
- Repository state if relevant

## Next Steps
1. [What should happen next]
</output>

{{#if summaryLanguage}}
<instruction>
Language requirement: Write ALL handoff prose in {{summaryLanguage}} (the user's primary language). Keep Markdown section headings, code, commands, file paths, symbol names, exact error messages, and quoted output verbatim.
</instruction>
{{/if}}

{{#if promptExtension}}
<instruction>
Additional handoff guidance (supplements — does not replace — the required structure and critical rules above):
{{promptExtension}}
</instruction>
{{/if}}

{{#if additionalFocus}}
<instruction>
Additional focus: {{additionalFocus}}
</instruction>
{{/if}}
