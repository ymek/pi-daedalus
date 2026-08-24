# Runtime-Enforced Engineering Control

For normal engineering, use `/develop <task or multiple tasks>` or plain `/engineer <task>`. Both enter the canonical `/goal` state machine, which is the only recommended repository completion loop. When Pi starts outside Git, the validated `defaultWorkspace` runtime preference supplies the repository; a real Git cwd always wins. The mode-specific controller below remains an explicitly invoked compatibility surface and is mutually exclusive with that goal.

The compatibility controller is a Pi-native TypeScript extension at `extensions/engineering-controller/index.ts`.

It converts the controlled engineering workflow from prompt guidance into a persistent runtime state machine.

## Enforcement

Starting `/engineer --mode=<explicit-compatibility-mode> ...` or a mode-specific alias creates a persisted controller state. Plain `/engineer <task>` does not; it enters `/goal`. While compatibility-controller state is `running`:

- `before_agent_start` injects the current gate state into every parent turn.
- source mutation is blocked before plan approval;
- read-only mode blocks source mutation entirely;
- common irreversible/external shell actions are blocked inside the automatic loop;
- the LLM must call `engineering_gate` for stage transitions;
- `PASS` is rejected unless all mandatory gates are satisfied for the current source revision;
- source changes invalidate downstream review and validation evidence;
- additive user instructions are persisted as controller task IDs, reset the plan when required, and must reach `proven` through `task_complete` evidence before PASS;
- `agent_settled` advances each settled session leaf at most once and automatically queues another turn when the controlled task is still non-terminal;
- an active `/goal` and a nonterminal engineering controller are mutually exclusive; repository-owner checks also reject a controller when another Pi session owns the repository goal;
- state survives reload/resume through Pi custom session entries;
- cycle, time, and stall budgets provide deterministic termination.

Pi's current extension API explicitly supports lifecycle interception, persistent `appendEntry()` state, custom commands/tools, and automatic follow-up turns through `sendMessage(..., { triggerTurn: true })`. The controller uses those native primitives rather than a simulated prompt loop.

## Terminal states

A controlled task can stop only in one of these states:

- `pass`
- `blocked`
- `requires_approval`
- `failed`
- `failed_budget`

Ordinary assistant prose cannot set a terminal state.

## PASS contract

`engineering_gate(action="pass")` is rejected unless every gate required by the selected mode is fresh:

- `audit`: read-only acceptance manifest and final double-check; no fabricated implementation or integration.
- `direct`: approved implementation, targeted deterministic validation, and final double-check.
- `delegate`, `debug`, `team`, `ui`, and `auto`: implementation, fresh acceptance, aggregate validation, and final double-check.
- `swarm`: implementation, per-lane acceptance, serial integration, aggregate validation, adversarial watchdog, and final double-check.

All modes require an approved plan unless read-only, current-revision evidence, and zero unresolved critical defects. Validation gates require a recorded command with `exitCode=0`; acceptance/watchdog gates require reviewer identity. Swarm requires `--writer-lanes=2..4`. On a dirty source checkout it safely downgrades to team mode with one serial shared-workspace writer. Otherwise acceptance requires a distinct `laneId`, independent reviewer, `runId`, and validated native handoff artifact for every declared lane before integration can begin.

## Commands

```text
/engineer <task>
/engineer-team <task>
/engineer-swarm <task>
/engineer-goal <task>
/engineer-debug <task>
/engineer-ui <task>
/engineer-audit <task>
/engineering-status
/engineering-approve-plan
/engineering-resume <resolution evidence>
/engineering-abort <reason>
/approval-mode on|off|status
```

`Alt+Shift+Tab` toggles the same approval preference. The persistent footer displays `approval:AUTO` or `approval:MANUAL`; manual is the safe default and malformed preference state fails back to manual.

`/develop`, plain `/engineer <task>`, and `/goal` are the same canonical research-first completion loop. Their final quality stage automatically expands the `double-check` skill; confirmed repairs invalidate stale task proof and return through validation and independent review, with a three-clean-review-round cap. `/engineer-goal <task>` and `/engineer --mode=goal <task>` delegate directly to `/goal`; they create repository-scoped session-owned goal state and do not create engineering-controller state. These engineering entry points fail early outside a Git workspace so a source-tracked goal cannot be accidentally created in the home directory.

The agent-callable `goal_start` tool solves the complementary case where Pi was launched outside the target repository. It accepts a stable request ID and explicit Git workspace, binds that repository to the current Pi session through a durable `goal-workspace-binding` entry, and invokes the same canonical state constructor. Identical replay is idempotent; conflicting active-goal replacement is rejected, and any active controller blocks creation. Tool creation does not recursively enqueue kickoff—normal goal continuation takes over after the creating turn.

While goal or controller work is active, only explicitly additive interactive/RPC instructions are queued and trigger plan reconciliation; status questions, corrections, and ordinary conversation are not converted into tasks. Bare or explicit stop/pause/cancel/abort instructions stop the active loop. The separate Developer Board/task-manager ledger works without either completion authority and never bypasses their gates.

`/engineer` accepts:

```text
--mode=auto|direct|delegate|debug|team|swarm|goal|ui|audit
# goal delegates to /goal; the other values start the controller
--approval=read-only|plan-gated-auto
--max-cycles=1..100
--writer-lanes=0..4
```

Unknown options and invalid values fail visibly; they are never silently folded into the task text. `/team-software` and `/audit-software` are real extension aliases, not prompt-only approximations.

Controlled mutating modes use `plan-gated-auto`: in `approval:MANUAL`, the plan requires confirmation once and then reversible in-scope implementation and validation proceed automatically. In `approval:AUTO`, `plan_ready` is accepted without the confirmation pause. Auto approval never changes audit/read-only tool authority, Git protection, destructive-operation policy, credential boundaries, or external-effect authorization.

## Gate tool

The controller registers `engineering_gate`, which supports:

```text
plan_ready
task_complete
implementation_complete
lane_acceptance_passed
integration_complete
aggregate_validation_passed
watchdog_passed
double_check_passed
requires_approval
blocked
failed
pass
```

`task_complete` requires tracked additive task IDs plus concrete evidence; tasks move `pending → planned → proven`, and PASS rejects every non-proven additive task. Each review/validation stage requires structured evidence. The controller intentionally does not accept a bare prose claim as completion.

## Workspace policy

The shared workspace is the default for single-writer and read-only work. Worktrees are allowed only when the task contract records `parallel-writers`, `risk-isolation`, or `explicit-user-request`. Dirty repository state alone never forces a worktree. Parallel read-only auditors share the checkout unless a named test requires mutable isolation.

Before multiple writers launch, the task contract records exact ownership and isolation paths. `/subagents-fleet`, native run receipts, handoff manifests, and supervisor messages are the authoritative board and communication surfaces; missions and scheduled runs are disabled by default. Conductor projects goal/checklist/native lane status and records immutable task/run receipts but never replaces those control paths. Routine progress is event/UI-only; actionable attention wakes the parent once to steer/resume or recover only the affected lane. Writer relaunch requires lease transfer and retry limits. Integration is serial. Cleanup removes only task-created, clean, merged, accepted, unowned resources and never force-deletes a branch or dirty worktree.

## Scope of enforcement

The controller governs the parent Pi session. `pi-subagents` remains the worker runtime. For worktree swarms, child writers still use lane contracts and acceptance roles; the parent controller prevents the overall task from terminating until their results have been accepted, integrated, validated, watchdog-reviewed, and double-checked.

The package-level Git safety extension blocks destructive or ambiguous `origin/main` operations even outside a running controller. Repository-local pre-commit/pre-push hooks enforce generated checks and fast-forward-only main publication. Goal/controller tool hooks provide the active-loop mutation boundary; the default profile does not load a second command-policy engine.
