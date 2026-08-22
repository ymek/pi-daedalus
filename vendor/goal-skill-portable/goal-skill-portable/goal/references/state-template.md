# Goal state file

Write exactly this structure to `.cursor/goal/state.md`. Keep machine fields in the frontmatter. Keep the contract in the body so the stop hook can restate the condition. The **Original request** section is the source of truth for the code-reviewer — copy the user's starting directive verbatim-ish; do not replace it with later summaries.

```markdown
---
status: active
iteration: 1
max_iterations: 25
stall_count: 0
conversation_id: ""
started_at: 2026-08-16T00:00:00Z
updated_at: 2026-08-16T00:00:00Z
last_verdict: not_yet
last_reason: starting
---

# Goal

## Original request

<source of truth: verbatim user directive / plan / docs that started this /goal>

## Condition

<one observable end state>

## Verification

<command, file, or artifact that proves the condition>

## Constraints

<what must not regress or be touched>

## Boundaries

<in-scope files, packages, tools>

## Iteration policy

Between iterations, record what changed, what the check showed, and the next best action. Cycle is plan → act → verify → review → evaluate.

## Blocked stop

If the check cannot run or no valid path remains, stop with attempted paths, evidence, the blocker, and the unlock.

## Progress

- iteration 1: starting
```

Valid `status` values: `active`, `paused`, `achieved`, `impossible`, `blocked`, `budget`, `cleared`.

Leave `conversation_id` as an empty quoted string. The stop hook fills it from the current chat so a different conversation cannot continue this goal.

`max_iterations` defaults to `25`. If the user wrote `or stop after N turns`, use that N.
