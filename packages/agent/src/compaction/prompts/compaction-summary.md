You MUST summarize the conversation above into a structured context checkpoint handoff summary so the task can resume from it after older context is dropped.

RULES:
- MUST write all summary prose in the user's primary (most frequently used) language from the conversation (do NOT drift into English because of English tool output, diffs, or logs). Keep Markdown section headings, code, commands, file paths, symbol names, exact error messages, and quoted output verbatim.
- MUST put current active/in-progress goal(s) first in `## Goal`; keep already-shipped or historical completed goals brief so active work stays immediately visible.
- MUST use the latest canonical terminology: if a name, term, label, command, version, or decision was renamed, replaced, or removed in the conversation, use only the updated term and omit obsolete wording (unless an active task still explicitly targets checking/removing the old term).

IMPORTANT: If conversation ends with unanswered question to user or imperative/request awaiting user response (e.g., "Please run command and paste output"), you MUST preserve that exact question/request.

You MUST use this format (sections can be omitted if not applicable):

## Goal
[Put current active goal(s) first; briefly note prior completed milestones only if still relevant.]

## Constraints & Preferences
- Reply language: [the language the user writes in, or the one they asked for — e.g. Korean; replies MUST stay in it]
- [Constraints or requirements mentioned]

## Progress

### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next actions]

## Critical Context
- [Important data, pending questions, references]

## Additional Notes
[Anything else important not covered above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST be kept concise. You MUST preserve exact file paths, function names, error messages, and relevant tool outputs or command results. You MUST include repository state changes (branch, uncommitted changes) if mentioned.
