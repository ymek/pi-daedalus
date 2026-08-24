# Goal state template v2

The extension writes this file atomically before the first `/goal` model turn. Do not delete machine fields or reuse a stale `revision` in `goal_gate`.

```markdown
---
state_version: 2
revision: 1
status: "active"
phase: "intake"
iteration: 1
max_iterations: 25
stall_count: 0
conversation_id: ""
last_continuation_leaf: ""
source_revision: 0
validated_revision: -1
reviewed_revision: -1
double_checked_revision: -1
checklist_revision: 0
plan_approved: false
unresolved_critical: 0
original_request_sha256: "<sha256>"
last_gate: "start"
last_progress_gate: ""
started_at: "<ISO timestamp>"
updated_at: "<ISO timestamp>"
last_verdict: "not_yet"
last_reason: "intake contract must be completed and gated"
---

# Goal

## Original request

<original directive, persisted before the first model turn>

## Condition

<one observable end state>

## Verification

<exact commands/runtime artifacts>

## Constraints

<safety and non-regression boundaries>

## Boundaries

<in-scope systems and protected state>

## Blocked stop

<exact conditions that require an unlock instead of unsafe assumptions>

## Progress

- intake: original directive persisted.
```

The append-versioned checklist lives beside the current session's `state.md` and validates against `schemas/goal-checklist.schema.json`. Prompt, research, and plan artifacts live under the `artifactDirectory` reported by `[SYSTEM GOAL RUNTIME]` and must be content-addressed.
