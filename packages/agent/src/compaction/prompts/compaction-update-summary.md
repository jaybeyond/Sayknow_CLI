You MUST incorporate new messages above into the existing handoff summary in <previous-summary> tags; the task resumes from this summary after older context is dropped.
RULES:
- MUST write all summary prose in the user's primary (most frequently used) language from the conversation; if `<previous-summary>` contains English or stale prose from an earlier compaction, rewrite/translate retained items into the user's primary language instead of copying English verbatim
- MUST preserve still-relevant active goals, decisions, and context from `<previous-summary>`, while pruning or collapsing already-shipped historical clutter that no longer affects active work
- MUST replace superseded terminology everywhere: if names, terms, labels, commands, versions, files, or decisions were renamed, replaced, or removed in newer messages, rewrite retained items to use only the latest canonical terms and drop obsolete/old wording (never carry forward retired names unless an active task still explicitly targets checking/removing them)
- MUST put current active/in-progress goal(s) first in `## Goal` so current work is immediately visible
- MUST add new progress, decisions, and context from new messages
- MUST update Progress: move items from "In Progress" to "Done" when completed
- MUST update "Next Steps" based on what was accomplished
- MUST preserve exact file paths, function names, commands, and error messages verbatim
- MUST remove anything superseded, resolved, or no longer relevant

IMPORTANT: If new messages end with unanswered question or request to user, you MUST add it to Critical Context (replacing any previous pending question if answered).

You MUST use this format (omit sections if not applicable):

## Goal
[Put current active goal(s) first; collapse or drop old completed/shipped goals that no longer need detail]

## Constraints & Preferences
- Reply language: [the language the user writes in, or the one they asked for — e.g. Korean; replies MUST stay in it]
- [Preserve still-active constraints; update or drop superseded ones]

## Progress

### Done
- [x] [Concise completed tasks/changes still relevant to current work]

### In Progress
- [ ] [Current work—update based on progress]

### Blocked
- [Current blockers—remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (keep still-active decisions; update or drop superseded ones)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context; add new if needed]

## Additional Notes
[Other important info not fitting above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST be kept concise. You MUST preserve relevant tool outputs/command results. You MUST include repository state changes (branch, uncommitted changes) if mentioned.
