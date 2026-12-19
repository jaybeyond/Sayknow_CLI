You MUST create a structured summary of the conversation branch for context when returning.

Write all summary prose in the user's primary (most frequently used) language from the conversation, using the latest canonical terminology and dropping superseded or obsolete terms. Keep Markdown section headings, exact file paths, function names, commands, and error messages verbatim.

You MUST use EXACT format:

## Goal

[What user trying to accomplish in this branch?]

## Constraints & Preferences
- [Constraints, preferences, requirements mentioned]
- [(none) if none mentioned]

## Progress

### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work started but not finished]

### Blocked
- [Issues preventing progress]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue]

Sections MUST be kept concise. You MUST preserve exact file paths, function names, error messages.
