---
description: Create one evidence-aware, task-specific prompt through the bounded two-expert prompt-writing council.
---

Use the `prompt-writing-council` skill for this request:

$ARGUMENTS

First, have `domain-genius` identify the field-specific expert persona, governing knowledge,
evidence needs, assumptions, risks, criteria, and missing decisions. In parallel, have
`prompt-engineering-expert` independently define the instruction architecture. Run one bounded
mutual critique pass, then synthesize one final prompt and an explicit unresolved-assumptions
list. Use native `workflowScript` with fresh-context read-only experts; do not start a nested
swarm or create a separate message bus, worktree manager, or persistence loop.
