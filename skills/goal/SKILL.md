---
name: goal
description: >-
  Run the canonical Pi completion contract until every MUST requirement is proven,
  independently reviewed, double-checked, and accepted by the hook-enforced goal_gate.
  Use for /goal objectives; runtime hooks, not this document, own enforcement.
disable-model-invocation: true
---

# Hook-enforced `/goal`

The package extension is the authority. This Agent Skill explains how to satisfy it; text in this file cannot bypass a gate, unblock mutation, or mark a goal achieved.

## Command surface

```text
/goal <directive>   start/replace after persisting the original directive
/goal               report status
/goal pause         pause
/goal resume        resume
/goal clear         terminate and clear ownership
```

Use `/goal`, not a family of simple/new/existing variants. The runtime classifies existing versus greenfield work and asks the user only when ambiguity changes safety, scope, authority, cost, or the observable result.

## Canonical phases

`intake → research → [optional prompt council] → plan → execute → validate → review → double-check → achieved`

Use `goal_gate` for every transition. Supply `expectedRevision` from the current status. Stale revisions, illegal transitions, mutable prompt artifacts, self-review, missing documentation impact, stale source evidence, or unproven MUST tasks are rejected.

### 1. Intake

Build a complete intake contract for the current session-owned goal:

- Original request (already persisted by the extension before the first turn)
- Condition
- Verification
- Constraints
- Boundaries
- Blocked stop

State and checklist control files are extension-owned; do not edit them directly. Classify ambiguity and record safe assumptions. If every safe path materially differs, ask a focused user question and block with the exact unlock. Once the contract is testable, call `goal_gate(action="contract_ready")` with all five editable sections in the `contract` object; the extension persists them atomically and advances to research.

### 2. Research before prompt writing

For an existing implementation, inspect project structure, relevant symbols, callers, tests, docs, runtime policy, and the current source baseline. For greenfield work, record the empty baseline plus current domain/ecosystem evidence. Use read-only subagents when they materially improve discovery.

Write the research artifact under the session-specific `artifactDirectory` reported by `[SYSTEM GOAL RUNTIME]`, then call `research_ready` with that artifact path. The goal runtime reads the exact bytes through its protected artifact path, materializes the content-addressed copy, and records its digest; no Bash hashing step is required.

### 3. Optional prompt synthesis

Prompt synthesis is **skipped by default**. At `research_ready`, set `promptCouncil: "required"` only when the task is genuinely ambiguous, cross-domain, or requires a reusable high-stakes instruction artifact. Otherwise use `promptCouncil: "skip"` and proceed directly to planning.

When explicitly required, run `prompt-writing-council` once with distinct fresh-context `domain-genius` and `prompt-engineering-expert` runs, exactly one bounded critique, and parent synthesis. Run the workflow in the foreground so the goal cannot advance while children remain active. Inline the applicable output contract in each child task; never tell a child to resolve package-relative files from the project cwd. Persist the four content-addressed artifacts and call `prompts_ready` once.

### 4. Auto-approved goal plan

Build a detailed plan and immutable checklist from the research and synthesized prompt. Every delegated task that needs specialist judgment carries a content-addressed task-prompt path/digest before dispatch; do not defer that prerequisite until final review. Include validation, documentation impact, ownership, allowed paths, and recovery boundaries.

Call `plan_ready`. A valid goal plan is auto-approved by the goal runtime. Global approval preferences do not satisfy this gate. Git, credential, destructive-operation, external-effect, handoff, and audit safety remain unchanged.

### 5. Execute with native coordination

New user instructions are additive unless they explicitly stop, cancel, pause, abandon, or replace current work. The runtime persists them in the current session's `inbox.json` without pausing the goal. Map every pending directive to checklist task IDs, choose `sequential` when it depends on current work or overlaps ownership, choose `parallel` only when it is genuinely independent with disjoint ownership, then call `goal_gate(action="accept_directive")`. One parent remains authoritative in both cases.

Use the minimum pi-subagents lanes. Goal-owned delegation is foreground by default. Use one writer in the shared workspace unless the approved plan proves independent writer lanes and managed worktrees are safe. The parent owns integration.

Use Conductor only to link a current native run to an existing checklist task. Native non-workflow review proof requires exactly one host-produced durable completed or post-terminal accepted lane, event key, complete status, and matching reviewer; transcript text, custom receipt claims, or duplicate lanes are not proof. Provider failures use supported fallbacks. Resume a retained writer once before replacement; stop at the task retry cap.

For a prompt-receipted reviewer workflow, launch exactly one `runs.run` call with exactly two arguments: a literal workflow key and one static object with literal `agent` and `task` fields. Do not use spreads, computed properties, aliases, or dynamic values. The literal task must contain the checklist task ID, prompt artifact path, and digest. The runtime durably binds those immutable prompt bytes, child key, and reviewer to the host completion receipt; accepted prompt paths cannot be overwritten. If those bytes are lost or corrupted, preserve the old task history and add a new prompted repair task/run rather than forging or rewriting the old receipt. A completed structured workflow from before this receipt format is migrated once at session startup and is not rerun.

After each meaningful task, call `increment_complete` with current source revision, task IDs, successful command/runtime evidence, documentation impact, and zero unresolved critical issues. Independent per-increment review is required only when `plan_ready.reviewMode` is `per-increment`; the default `final-only` mode performs one fresh review after aggregate validation.

### 6. Validate, review, and double-check

When every MUST task has current-revision proof, call `execution_complete` to enter the validate phase, run aggregate validation, and call `validation_passed`. Commission one fresh independent review and call `review_passed` only when its must-fix findings are resolved.

After clean review, the runtime queues `/skill:double-check` as one dedicated expanded skill turn. It cannot be skipped with a prose claim or a direct gate call. Audit the original directive, actual diff, logical invariants and gaps, callers, negative paths, required integration wiring, relevant SOLID/DRY/KISS concerns, security/privacy, and release evidence; then call `double_check_passed`.

If review or double-check finds an in-scope defect, call `goal_gate(action="repair_required")`, add or reopen only the necessary task, and make the smallest coherent repair through the existing writer authority. Adding an actionable MUST task during validation or final review atomically returns the goal to execution and invalidates downstream proof while preserving the directive, checklist history, review count, and unrelated current-revision proof. Evidence-only repairs use targeted validation and do not rerun unrelated completed work. Any source change rolls the state back to current task proof, aggregate validation, and fresh independent review before the skill can run again.

Use `blocked` only for a concrete external unlock such as unavailable authority, credentials, or service state. A repairable finding is not terminal and must use `repair_required`. Repeat repair and review until clean; there is no lifetime review-round gate.

### 7. Completion

Only `goal_gate(action="achieved")` can set the durable status to achieved. It requires current validation, review, double-check, all MUST items PROVEN, and zero unresolved critical findings. After gate success, emit:

```text
<goal-promise>GOAL_ACHIEVED</goal-promise>
```

Blocked/impossible/budget terminal states do not emit the promise.

## Reliability rules

- Runtime hooks enforce mutation, phase, revision, and evidence constraints.
- Goal state, live receipts, pending calls, and transaction locks are session-scoped; one session must not pause, clear, consume, or reroute another session's work.
- Declared targeted test commands execute from the authenticated bound goal workspace even when Pi's ambient cwd differs.
- Background subagent completion notices are ignored. Interactive/RPC instructions are queued additively; only explicit stop/replace instructions pause the goal.
- Duplicate settled leaves and repeated gate calls are idempotent.
- Exactly one expanded double-check skill turn is queued per reviewed source revision.
- One settled increment without gate/evidence progress pauses continuation and reports the blocker rather than thrashing.
- `/engineer*` and `/goal` are mutually exclusive completion authorities.
- Never hide network activity, copy auth, or weaken checks to manufacture completion.
